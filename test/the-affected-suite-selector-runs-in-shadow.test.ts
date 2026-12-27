/**
 * W1-T4404 — one affected-suite selector, run in SHADOW beside every full coverage run.
 *
 * src/lib/affected-suites.ts decides which suites a change affects; CI records, for each file that
 * really failed, whether the selection had it, and `rmd preflight --coverage` reports the same
 * selection from the same function. Nothing is skipped anywhere until that record earns it (W1-T4406).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gitRepo } from "./helpers/git-repo.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

import {
  affectedSelectionOrFull,
  changedSymbols,
  fullRunTrigger,
  READ_MAP_FORMAT,
  readAffectedSuitesInput,
  selectAffectedSuites,
  shadowRecord,
  type AffectedSuitesInput,
  type ReadMapInput,
} from "../src/lib/affected-suites.js";
import { affectedSuitesStep } from "../src/lib/ci-parity.js";
import { RMD_TMP_PREFIX } from "../src/lib/tmp.js";

/** A small tree: b imports a, a suite imports b, a census suite READS a by path, one is unrelated,
 *  and a suite spawns a script it names by path rather than importing it. */
const TREE: Record<string, string> = {
  "src/a.ts": "export const a = 1;\n",
  "src/b.ts": 'import { a } from "./a.js";\nexport const b = a + 1;\n',
  "scripts/tool.mjs": "console.log(1);\n",
  "test/b.test.ts": 'import { b } from "../src/b.js";\n',
  "test/census.test.ts": 'await readFile(new URL("../src/a.ts", import.meta.url), "utf8");\n',
  "test/tool.test.ts": 'spawnSync(process.execPath, [join(ROOT, "scripts", "tool.mjs")]);\n',
  "test/unrelated.test.ts": "export {};\n",
};

/** The selector's input for the fixture tree and `changed`. */
function input(changed: string[], over: Partial<AffectedSuitesInput> = {}): AffectedSuitesInput {
  return {
    files: new Map(Object.entries(TREE)),
    // The census's own rule, applied to the fixture: a suite that reads the changed path as text.
    pathReaders: Object.keys(TREE).filter((f) => f.endsWith(".test.ts") && changed.some((c) => TREE[f]!.includes(`../${c}"`))),
    ...over,
  };
}
const select = (changed: string[], over: Partial<AffectedSuitesInput> = {}) => selectAffectedSuites(changed, input(changed, over));

const instancePauseSuite = "test/a-pause-holds-only-the-instance-it-targets.test.ts";
const instancePauseEdges = [
  "src/lib/operator-interventions.ts",
  "src/lib/sre-lane.ts",
  "src/run-task.ts",
  "test/inbox/a-cli-control-verb-counts-as-an-intervention-only-when-it-ran.test.ts",
];

function instancePauseInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [instancePauseSuite, ...instancePauseEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T16553: the selector covers the recorded suite for every recorded edge", async (t) => {
  const input = instancePauseInput();
  for (const edge of instancePauseEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      assert.equal(selection.fullRun, false);
      assert.ok(selection.suites.includes(instancePauseSuite), `${edge}: floor`);
      assert.ok(selection.narrow?.includes(instancePauseSuite), `${edge}: narrow`);
    });
  }
  assert.ok(!selectAffectedSuites(["src/a.ts"], input).suites.includes(instancePauseSuite));
});

test("W1-T16553: the shadow record reads the recorded suite as selected for every recorded edge", async (t) => {
  const input = instancePauseInput();
  for (const edge of instancePauseEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      const record = shadowRecord(selection, [instancePauseSuite], { [instancePauseSuite]: "failed" });
      assert.equal(record.fullRun, false);
      assert.deepEqual(record.failures, [
        { file: instancePauseSuite, floor: "selected", narrow: "selected", retry: "failed" },
      ]);
    });
  }
});

test("W1-T16553: the selector still selects every suite it selected before the repair", () => {
  const input = {
    ...instancePauseInput(),
    pathReaders: ["test/census.test.ts"],
    symbolSuites: ["test/b.test.ts"],
    recentFailures: ["test/unrelated.test.ts"],
  };
  // Removing the target disables only its additive rule, leaving the other selection arms active.
  const priorFiles = new Map(input.files);
  priorFiles.delete(instancePauseSuite);
  for (const edge of [...instancePauseEdges, "src/a.ts"]) {
    const before = selectAffectedSuites([edge], { ...input, files: priorFiles });
    const after = selectAffectedSuites([edge], input);
    assert.equal(before.fullRun, false, edge);
    assert.equal(after.fullRun, false, edge);
    assert.ok(before.narrow, edge);
    for (const suite of [...input.pathReaders, ...input.symbolSuites, ...input.recentFailures]) {
      assert.ok(before.narrow.includes(suite), `${edge}: prior arm selects ${suite}`);
    }
    const expected = (suites: readonly string[]) => instancePauseEdges.includes(edge)
      ? [...new Set([...suites, instancePauseSuite])].sort() : suites;
    assert.deepEqual(after.suites, expected(before.suites), `${edge}: floor preserved`);
    assert.deepEqual(after.narrow, expected(before.narrow), `${edge}: narrow preserved`);
  }
});

const draftFinalMessageSuite = "test/inbox/the-draft-lane-reads-one-final-message.test.ts";
const draftFinalMessageEdges = [
  "src/lib/plan.ts",
  "test/plan/the-plan-loader-refuses-a-verify-that-is-not-auto-or-human.test.ts",
] as const;

function draftFinalMessageInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [draftFinalMessageSuite, ...draftFinalMessageEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T16279: the selector covers the recorded suite for every recorded edge", async (t) => {
  const input = draftFinalMessageInput();
  for (const edge of draftFinalMessageEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      assert.equal(selection.fullRun, false);
      assert.ok(selection.narrow?.includes(draftFinalMessageSuite));
      assert.ok(selection.suites.includes(draftFinalMessageSuite));
    });
  }
  assert.ok(!selectAffectedSuites(["src/a.ts"], input).narrow?.includes(draftFinalMessageSuite));
});

test("W1-T16279: the shadow record reads the recorded suite as selected for every recorded edge", async (t) => {
  const input = draftFinalMessageInput();
  for (const edge of draftFinalMessageEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      const record = shadowRecord(selection, [draftFinalMessageSuite], { [draftFinalMessageSuite]: "failed" });
      assert.equal(record.fullRun, false);
      assert.deepEqual(record.failures, [
        { file: draftFinalMessageSuite, floor: "selected", narrow: "selected", retry: "failed" },
      ]);
    });
  }
});

test("W1-T16279: the selector still selects every suite it selected before the repair", () => {
  const input = {
    ...draftFinalMessageInput(),
    pathReaders: ["test/census.test.ts"],
    symbolSuites: ["test/b.test.ts"],
    recentFailures: ["test/unrelated.test.ts"],
  };
  for (const edge of draftFinalMessageEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    // Both edges previously selected the plan suite in the floor; the narrow arm kept only
    // the changed test plus the path-reader, symbol and recent-failure selections.
    assert.deepEqual(selection.suites, [
      draftFinalMessageEdges[1], ...input.pathReaders, ...input.recentFailures, draftFinalMessageSuite,
    ].sort(), `${edge}: floor preserved`);
    assert.deepEqual(selection.narrow, [
      ...(edge === draftFinalMessageEdges[1] ? [edge] : []),
      ...input.pathReaders, ...input.symbolSuites, ...input.recentFailures, draftFinalMessageSuite,
    ].sort(), `${edge}: narrow preserved`);
  }
});

const handFilingDestinationSuite = "test/worker/run-task/a-hand-filing-follows-the-plan-destination.test.ts";
const handFilingDestinationEdges = [
  "scripts/plan-reader-catalog-baseline.json",
  "src/lib/plan.ts",
  "test/plan/a-satellite-plans-core-records-resolve-their-dependencies-in-the-core-catalog.test.ts",
] as const;

function handFilingDestinationInput(includeSuite = true): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of ["src/lib/plan.ts", handFilingDestinationEdges[2], ...(includeSuite ? [handFilingDestinationSuite] : [])]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return {
    files,
    pathReaders: [],
    symbolSuites: [],
    packageRoot: REPO_ROOT,
    readMap: {
      map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
      drift: { distance: 0, changedSinceMap: [] },
    },
  };
}

test("W1-T16458: the selector covers the recorded suite for every recorded edge", () => {
  const input = handFilingDestinationInput();
  for (const edge of handFilingDestinationEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(handFilingDestinationSuite), `${edge} must select ${handFilingDestinationSuite}`);
  }
});

test("W1-T16458: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = handFilingDestinationInput();
  for (const edge of handFilingDestinationEdges) {
    const selection = selectAffectedSuites([edge], input);
    const { failures } = shadowRecord(selection, [handFilingDestinationSuite], { [handFilingDestinationSuite]: "failed" });
    assert.deepEqual(failures, [
      { file: handFilingDestinationSuite, floor: "selected", narrow: "selected", retry: "failed" },
    ], edge);
  }
});

test("W1-T16458: the selector still selects every suite it selected before the repair", () => {
  const before = handFilingDestinationInput(false);
  const after = handFilingDestinationInput();
  for (const edge of handFilingDestinationEdges) {
    const prior = selectAffectedSuites([edge], before);
    const repaired = selectAffectedSuites([edge], after);
    assert.equal(prior.fullRun, repaired.fullRun, edge);
    assert.ok(prior.suites.every((suite) => repaired.suites.includes(suite)), `${edge} lost a prior selection`);
    assert.ok(repaired.suites.includes(handFilingDestinationSuite), `${edge} must add the recorded suite`);
  }
});

test("W1-T16214: the selector still selects every suite it selected before the repair", () => {
  const input = {
    ...shadowInstanceInput(),
    pathReaders: ["test/census.test.ts"],
    symbolSuites: ["test/b.test.ts"],
    recentFailures: ["test/unrelated.test.ts"],
  };
  for (const edge of [...shadowInstanceEdges, "src/a.ts"]) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    // Before the repair, both recorded edges selected the CI regression in the floor;
    // only its own changed-test edge selected it in narrow. The unrelated graph stays intact.
    const priorFloor = [...input.pathReaders, ...input.recentFailures,
      ...(edge === "src/a.ts" ? ["test/b.test.ts"] : [shadowInstanceEdges[1]])];
    const priorNarrow = [...input.pathReaders, ...input.symbolSuites, ...input.recentFailures,
      ...(edge === shadowInstanceEdges[1] ? [edge] : [])];
    for (const suite of priorFloor) assert.ok(selection.suites.includes(suite), `${edge} lost ${suite}`);
    for (const suite of priorNarrow) assert.ok(selection.narrow?.includes(suite), `${edge} lost narrow ${suite}`);
    assert.deepEqual(selection.recentOnly, {
      floor: input.recentFailures, narrow: input.recentFailures,
    });
  }
});

const shadowInstanceSuite = "test/shadow-instance-safety.test.ts";
const shadowInstanceEdges = [
  "src/lib/arm-auto-merge.ts",
  "test/github/a-pr-is-not-armed-on-ci-that-missed-mains-change-to-its-own-files.test.ts",
] as const;

function shadowInstanceInput(): AffectedSuitesInput {
  return {
    files: new Map([...Object.entries(TREE), ...[shadowInstanceSuite, ...shadowInstanceEdges].map(
      (file): [string, string] => [file, readFileSync(join(REPO_ROOT, file), "utf8")],
    )]),
    pathReaders: [],
    symbolSuites: [],
    packageRoot: REPO_ROOT,
  };
}

test("W1-T16214: the selector covers the recorded suite for every recorded edge", () => {
  const input = shadowInstanceInput();
  for (const edge of shadowInstanceEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.narrow?.includes(shadowInstanceSuite), edge);
  }
  assert.ok(!selectAffectedSuites(["src/a.ts"], input).narrow?.includes(shadowInstanceSuite));
});

test("W1-T16214: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = shadowInstanceInput();
  for (const edge of shadowInstanceEdges) {
    const selection = selectAffectedSuites([edge], input);
    const record = shadowRecord(selection, [shadowInstanceSuite], { [shadowInstanceSuite]: "failed" });
    assert.equal(record.fullRun, false, edge);
    assert.deepEqual(record.failures, [
      { file: shadowInstanceSuite, floor: "selected", narrow: "selected", retry: "failed" },
    ], edge);
  }
});

test("W1-T16214: the selector still selects every suite it selected before the repair", () => {
  const input = {
    ...shadowInstanceInput(),
    pathReaders: ["test/census.test.ts"],
    symbolSuites: ["test/b.test.ts"],
    recentFailures: ["test/unrelated.test.ts"],
  };
  for (const edge of [...shadowInstanceEdges, "src/a.ts"]) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    // Before the repair, both recorded edges selected the CI regression in the floor;
    // only its own changed-test edge selected it in narrow. The unrelated graph stays intact.
    const priorFloor = [...input.pathReaders, ...input.recentFailures,
      ...(edge === "src/a.ts" ? ["test/b.test.ts"] : [shadowInstanceEdges[1]])];
    const priorNarrow = [...input.pathReaders, ...input.symbolSuites, ...input.recentFailures,
      ...(edge === shadowInstanceEdges[1] ? [edge] : [])];
    for (const suite of priorFloor) assert.ok(selection.suites.includes(suite), `${edge} lost ${suite}`);
    for (const suite of priorNarrow) assert.ok(selection.narrow?.includes(suite), `${edge} lost narrow ${suite}`);
    assert.deepEqual(selection.recentOnly, {
      floor: input.recentFailures, narrow: input.recentFailures,
    });
  }
});

const reviewFlowSuite = "test/flow-awaiting-review-checks-green-review-never-posted.test.ts";
const reviewFlowEdges = [
  "src/lib/review-sticky-provider.ts",
  "src/lib/reviewer-model-incidents.ts",
  "src/lib/sweep.ts",
  "src/lib/worker-provider.ts",
  "src/lib/worker.ts",
  "test/review/a-diverged-reviewer-model-serves-no-code-pr-review.test.ts",
];

function reviewFlowInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [reviewFlowSuite, "test/helpers/sweep-test.ts", ...reviewFlowEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T16323: the selector covers the recorded suite for every recorded edge", () => {
  const input = reviewFlowInput();
  for (const edge of reviewFlowEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.narrow?.includes(reviewFlowSuite), edge);
  }
  assert.ok(!selectAffectedSuites(["src/a.ts"], input).narrow?.includes(reviewFlowSuite));
});

test("W1-T16323: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = reviewFlowInput();
  for (const edge of reviewFlowEdges) {
    const selection = selectAffectedSuites([edge], input);
    const { failures } = shadowRecord(selection, [reviewFlowSuite], { [reviewFlowSuite]: "failed" });
    assert.deepEqual(failures, [
      { file: reviewFlowSuite, floor: "selected", narrow: "selected", retry: "failed" },
    ], edge);
  }
});

test("W1-T16323: the selector still selects every suite it selected before the repair", () => {
  const input = {
    ...reviewFlowInput(),
    pathReaders: ["test/census.test.ts"],
    symbolSuites: ["test/b.test.ts"],
    recentFailures: ["test/unrelated.test.ts"],
  };
  // The rule is inactive when its target is absent. All other selection arms still run.
  const priorFiles = new Map(input.files);
  priorFiles.delete(reviewFlowSuite);
  const withTarget = (suites: readonly string[]) => [...new Set([...suites, reviewFlowSuite])].sort();
  for (const edge of reviewFlowEdges) {
    const prior = selectAffectedSuites([edge], { ...input, files: priorFiles });
    const after = selectAffectedSuites([edge], input);
    assert.equal(prior.fullRun, false, edge);
    assert.equal(after.fullRun, false, edge);
    assert.ok(prior.narrow, edge);
    assert.deepEqual(after.suites, withTarget(prior.suites), `${edge}: floor`);
    assert.deepEqual(after.narrow, withTarget(prior.narrow), `${edge}: narrow`);
  }
});

const issueGardenSuite = "test/a-managed-repo-runs-the-issue-garden-in-shadow.test.ts";
const flowGardenSuite = "test/gardeners/the-flow-garden-runs-on-every-managed-repo-in-shadow.test.ts";
const issueGardenEdges = [
  "src/lib/flow-gardener.ts",
  "src/lib/garden-registry.ts",
  "src/run-task.ts",
  flowGardenSuite,
] as const;

const stalenessClockScanSuite = "test/ci/gates/every-fixture-the-staleness-scan-listed-ages-from-the-clock.test.ts";
const stalenessClockScanEdges = [
  "src/cli/commands/review.ts",
  "src/lib/review.ts",
  "test/review/a-review-the-reclaim-aborted-posts-no-pending-and-stops-its-proofs.test.ts",
] as const;

const inboxBakeoffSuite = "test/the-inbox-draft-lead-is-chosen-by-a-bake-off.test.ts";
const planSource = "src/lib/plan.ts";
const planVerifySuite = "test/plan/the-plan-loader-refuses-a-verify-that-is-not-auto-or-human.test.ts";
const inboxBakeoffEdges = [planSource, planVerifySuite];

function inboxBakeoffInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [inboxBakeoffSuite, "src/lib/inbox.ts", ...inboxBakeoffEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T16290: the selector covers the recorded suite for every recorded edge", async (t) => {
  const input = inboxBakeoffInput();
  for (const edge of inboxBakeoffEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      assert.equal(selection.fullRun, false);
      assert.ok(selection.narrow?.includes(inboxBakeoffSuite));
    });
  }
  assert.ok(!selectAffectedSuites(["src/a.ts"], input).narrow?.includes(inboxBakeoffSuite));
});

test("W1-T16290: the shadow record reads the recorded suite as selected for every recorded edge", async (t) => {
  const input = inboxBakeoffInput();
  for (const edge of inboxBakeoffEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      const record = shadowRecord(selection, [inboxBakeoffSuite], { [inboxBakeoffSuite]: "failed" });
      assert.equal(record.fullRun, false);
      assert.deepEqual(record.failures, [{
        file: inboxBakeoffSuite, floor: "selected", narrow: "selected", retry: "failed",
      }]);
    });
  }
});

test("W1-T16290: the selector still selects every suite it selected before the repair", () => {
  const input = {
    ...inboxBakeoffInput(),
    pathReaders: ["test/census.test.ts"],
    symbolSuites: ["test/b.test.ts"],
    recentFailures: ["test/unrelated.test.ts"],
  };
  for (const edge of inboxBakeoffEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    // The floor already reached both suites from plan.ts and kept the validation suite on its own edge.
    const floor = [planVerifySuite, inboxBakeoffSuite, ...input.pathReaders, ...input.recentFailures];
    const priorNarrow = [...input.pathReaders, ...input.symbolSuites, ...input.recentFailures];
    if (edge === planVerifySuite) priorNarrow.push(planVerifySuite);
    assert.deepEqual(selection.suites, floor.sort(), edge);
    assert.deepEqual(selection.narrow, [...priorNarrow, inboxBakeoffSuite].sort(), edge);
  }
});

function stalenessClockScanInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [stalenessClockScanSuite, ...stalenessClockScanEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T16231: the selector covers the recorded suite for every recorded edge", () => {
  const input = stalenessClockScanInput();
  for (const edge of stalenessClockScanEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(stalenessClockScanSuite), `${edge}: floor`);
    assert.ok(selection.narrow?.includes(stalenessClockScanSuite), `${edge}: narrow`);
  }
});

test("W1-T16231: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = stalenessClockScanInput();
  for (const edge of stalenessClockScanEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.deepEqual(shadowRecord(selection, [stalenessClockScanSuite], {
      [stalenessClockScanSuite]: "failed",
    }).failures, [{
      file: stalenessClockScanSuite, floor: "selected", narrow: "selected", retry: "failed",
    }], edge);
  }
});

test("W1-T16231: the selector still selects every suite it selected before the repair", () => {
  const input = stalenessClockScanInput();
  const priorFiles = new Map(input.files);
  priorFiles.delete(stalenessClockScanSuite);
  const withTarget = (suites: readonly string[]) => [...new Set([...suites, stalenessClockScanSuite])].sort();
  for (const edge of stalenessClockScanEdges) {
    const prior = selectAffectedSuites([edge], { ...input, files: priorFiles });
    const after = selectAffectedSuites([edge], input);
    assert.equal(after.fullRun, false, edge);
    assert.deepEqual(after.suites, withTarget(prior.suites), `${edge}: floor preserved`);
    assert.ok(prior.narrow, edge);
    assert.deepEqual(after.narrow, withTarget(prior.narrow), `${edge}: narrow preserved`);
  }
});

function issueGardenInput(): AffectedSuitesInput {
  const files = new Map([issueGardenSuite, ...issueGardenEdges].map((path) => [
    path, readFileSync(join(REPO_ROOT, path), "utf8"),
  ]));
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T15948: the selector covers the recorded suite for every recorded edge", async (t) => {
  const input = issueGardenInput();
  for (const edge of issueGardenEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      assert.equal(selection.fullRun, false);
      assert.ok(selection.narrow?.includes(issueGardenSuite));
    });
  }
});

test("W1-T15948: the shadow record reads the recorded suite as selected for every recorded edge", async (t) => {
  const input = issueGardenInput();
  for (const edge of issueGardenEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      const { failures } = shadowRecord(selection, [issueGardenSuite], { [issueGardenSuite]: "failed" });
      assert.deepEqual(failures, [
        { file: issueGardenSuite, floor: "selected", narrow: "selected", retry: "failed" },
      ]);
    });
  }
});

test("W1-T15948: the selector still selects every suite it selected before the repair", () => {
  const input = issueGardenInput();
  for (const edge of issueGardenEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.deepEqual(selection.suites, edge === "src/run-task.ts" ? [issueGardenSuite] : [issueGardenSuite, flowGardenSuite], edge);
    assert.deepEqual(selection.narrow, edge === flowGardenSuite ? [issueGardenSuite, flowGardenSuite] : [issueGardenSuite], edge);
  }
});

const moverRemovalSuite = "test/review/a-verified-mover-removal-is-admitted-and-every-other-move-shape-fails-closed.test.ts";
const stalledCatalogMoveSuite = "test/plan/an-in-flight-catalog-move-that-stalls-is-reported.test.ts";
const moverRemovalEdges = [
  "src/lib/ledger.ts",
  "src/lib/plan-task-move.ts",
  stalledCatalogMoveSuite,
];

function moverRemovalInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [moverRemovalSuite, ...moverRemovalEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T16068: the selector covers the recorded suite for every recorded edge", async (t) => {
  const input = moverRemovalInput();
  for (const edge of moverRemovalEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      assert.equal(selection.fullRun, false);
      assert.ok(selection.narrow?.includes(moverRemovalSuite));
    });
  }
  assert.ok(!selectAffectedSuites(["src/a.ts"], input).narrow?.includes(moverRemovalSuite));
});

test("W1-T16068: the shadow record reads the recorded suite as selected for every recorded edge", async (t) => {
  const input = moverRemovalInput();
  for (const edge of moverRemovalEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      const record = shadowRecord(selection, [moverRemovalSuite], { [moverRemovalSuite]: "failed" });
      assert.equal(record.fullRun, false);
      assert.deepEqual(record.failures, [
        { file: moverRemovalSuite, floor: "selected", narrow: "selected", retry: "failed" },
      ]);
    });
  }
});

test("W1-T16068: the selector still selects every suite it selected before the repair", () => {
  const input = {
    ...moverRemovalInput(),
    pathReaders: ["test/census.test.ts"],
    symbolSuites: ["test/b.test.ts"],
    recentFailures: ["test/unrelated.test.ts"],
  };
  for (const edge of moverRemovalEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    const priorFloor = [stalledCatalogMoveSuite, ...input.pathReaders, ...input.recentFailures];
    const priorNarrow = [...input.pathReaders, ...input.symbolSuites, ...input.recentFailures];
    if (edge === stalledCatalogMoveSuite) priorNarrow.push(edge);
    else priorFloor.push(moverRemovalSuite);
    for (const suite of priorFloor) assert.ok(selection.suites.includes(suite), `${edge} lost ${suite} from floor`);
    for (const suite of priorNarrow) assert.ok(selection.narrow?.includes(suite), `${edge} lost ${suite} from narrow`);
  }
});

const ledgerCompressionSuite = "test/ledger/compress-src-lib-ledger-ts.test.ts";
const ledgerCompressionEdges = [
  "src/lib/arm-auto-merge.ts",
  "test/arm-at-open.test.ts",
  "test/github/a-pr-is-not-armed-on-ci-that-missed-mains-change-to-its-own-files.test.ts",
  "test/shadow-instance-safety.test.ts",
] as const;
const ledgerCompressionInput: AffectedSuitesInput = {
  files: new Map([...Object.entries(TREE), ...[ledgerCompressionSuite, ...ledgerCompressionEdges].map(
    (file): [string, string] => [file, readFileSync(join(REPO_ROOT, file), "utf8")],
  )]),
  pathReaders: [],
  symbolSuites: [],
  packageRoot: REPO_ROOT,
};

test("W1-T16210: the selector covers the recorded suite for every recorded edge", async (t) => {
  for (const edge of ledgerCompressionEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], ledgerCompressionInput);
      assert.equal(selection.fullRun, false);
      assert.ok(selection.suites.includes(ledgerCompressionSuite), `${edge} must select ${ledgerCompressionSuite}`);
    });
  }
});

test("W1-T16210: the shadow record reads the recorded suite as selected for every recorded edge", async (t) => {
  for (const edge of ledgerCompressionEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], ledgerCompressionInput);
      const record = shadowRecord(selection, [ledgerCompressionSuite], { [ledgerCompressionSuite]: "failed" });
      assert.deepEqual(record.failures, [
        { file: ledgerCompressionSuite, floor: "selected", narrow: "selected", retry: "failed" },
      ]);
    });
  }
});

test("W1-T16210: the selector still selects every suite it selected before the repair", () => {
  const input = {
    ...ledgerCompressionInput,
    pathReaders: ["test/census.test.ts"],
    symbolSuites: ["test/tool.test.ts"],
    recentFailures: ["test/unrelated.test.ts"],
  };
  for (const edge of ledgerCompressionEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    const previouslySelected = [
      ...(edge.startsWith("test/") ? [edge] : []),
      ...input.pathReaders,
      ...input.recentFailures!,
    ];
    for (const suite of previouslySelected) {
      assert.ok(selection.suites.includes(suite), `${edge} lost previously selected ${suite}`);
    }
    for (const suite of [...input.symbolSuites, ...input.recentFailures!]) {
      assert.ok(selection.narrow?.includes(suite), `${edge} lost previously selected narrow suite ${suite}`);
    }
  }
});

const ledgerRotationSuite = "test/ledger-rotation.test.ts";
const ledgerRotationEdges = [
  "src/lib/sweep.ts",
  "test/sweep/a-fix-that-stood-down-without-a-pr-answer-releases-its-head.test.ts",
  "test/sweep/a-stood-down-repair-is-not-re-dispatched-on-the-same-head.test.ts",
  "test/sweep/a-taskless-fix-seed-releases-its-deferred-requeue.test.ts",
] as const;

const ledgerRotationInput: AffectedSuitesInput = {
  files: new Map([...Object.entries(TREE), ...[ledgerRotationSuite, ...ledgerRotationEdges].map(
    (file): [string, string] => [file, readFileSync(join(REPO_ROOT, file), "utf8")],
  )]),
  pathReaders: [],
  symbolSuites: [],
  packageRoot: REPO_ROOT,
};

test("W1-T15364: the selector covers the recorded suite for every recorded edge", async (t) => {
  const input = { ...ledgerRotationInput };
  for (const edge of ledgerRotationEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      assert.equal(selection.fullRun, false);
      assert.ok(selection.narrow?.includes(ledgerRotationSuite), `${edge} must select ${ledgerRotationSuite} in narrow`);
      assert.ok(selection.suites.includes(ledgerRotationSuite));
    });
  }
});

test("W1-T15364: the shadow record reads the recorded suite as selected for every recorded edge", async (t) => {
  const input = { ...ledgerRotationInput };
  for (const edge of ledgerRotationEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      assert.equal(selection.fullRun, false);
      assert.deepEqual(shadowRecord(selection, [ledgerRotationSuite], { [ledgerRotationSuite]: "failed" }).failures, [
        { file: ledgerRotationSuite, floor: "selected", narrow: "selected", retry: "failed" },
      ]);
    });
  }
});

test("W1-T15364: the selector still selects every suite it selected before the repair", () => {
  const input = { ...ledgerRotationInput };
  input.pathReaders = ["test/census.test.ts"];
  input.symbolSuites = ["test/tool.test.ts"];
  input.recentFailures = ["test/unrelated.test.ts"];
  for (const edge of ledgerRotationEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    // Pre-repair floor: sweep's importers, or the changed suite itself, plus readers and recent failures.
    const priorFloor = edge === "src/lib/sweep.ts" ? ledgerRotationEdges.slice(1) : [edge];
    for (const suite of [...priorFloor, ...input.pathReaders, ...input.recentFailures]) {
      assert.ok(selection.suites.includes(suite), `${edge} lost ${suite} from floor`);
    }
    const priorNarrow = edge === "src/lib/sweep.ts" ? [] : [edge];
    for (const suite of [...priorNarrow, ...input.pathReaders, ...input.symbolSuites, ...input.recentFailures]) {
      assert.ok(selection.narrow?.includes(suite), `${edge} lost ${suite} from narrow`);
    }
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], ledgerRotationInput);
  // The census names src/a.ts by a relative path (W1-T18546); the ledger rotation suite declares that it reads src/ (W1-T19282).
  assert.deepEqual(unrelated.suites, ["test/b.test.ts", "test/census.test.ts", ledgerRotationSuite]);
  assert.deepEqual(unrelated.narrow, ["test/census.test.ts", ledgerRotationSuite]);
});

const planBaseReaderSuite = "test/plan/plan-base-reader.test.ts";
const planBaseReaderEdges = [
  "src/lib/task-linter.ts",
  "test/plan/a-grep-proof-on-a-bare-identifier-must-name-its-call.test.ts",
] as const;

function planBaseReaderInput(): AffectedSuitesInput {
  const files = new Map([planBaseReaderSuite, ...planBaseReaderEdges].map((file) => [
    file, readFileSync(join(REPO_ROOT, file), "utf8"),
  ]));
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T16062: the selector covers the recorded suite for every recorded edge", () => {
  const input = planBaseReaderInput();
  for (const edge of planBaseReaderEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.narrow?.includes(planBaseReaderSuite), `${edge}: narrow`);
    assert.ok(selection.suites.includes(planBaseReaderSuite), `${edge}: floor`);
  }
});

test("W1-T16062: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = planBaseReaderInput();
  for (const edge of planBaseReaderEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.deepEqual(shadowRecord(selection, [planBaseReaderSuite], { [planBaseReaderSuite]: "failed" }).failures, [
      { file: planBaseReaderSuite, floor: "selected", narrow: "selected", retry: "failed" },
    ], edge);
  }
});

test("W1-T16062: the selector still selects every suite it selected before the repair", () => {
  const input = planBaseReaderInput();
  for (const edge of planBaseReaderEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    // The changed test was selected by the pre-repair floor and narrow arm as a changed suite.
    if (edge.startsWith("test/")) {
      assert.ok(selection.suites.includes(edge), `${edge}: lost from floor`);
      assert.ok(selection.narrow?.includes(edge), `${edge}: lost from narrow`);
    }
  }
});

const prerequisiteSplitSuite = "test/the-prerequisite-split-contract-has-no-optional-seam.test.ts";
const mainBeforeRebuildSuite = "test/sweep/a-pr-whose-only-red-main-fixed-takes-main-before-a-rebuild.test.ts";
const prerequisiteSplitEdges = ["src/lib/parked-pr-remedy.ts", "src/lib/sweep.ts", mainBeforeRebuildSuite];

function prerequisiteSplitInput(): AffectedSuitesInput {
  const files = new Map([prerequisiteSplitSuite, ...prerequisiteSplitEdges].map((file) => [
    file,
    readFileSync(join(REPO_ROOT, file), "utf8"),
  ]));
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T15296: the selector covers the recorded suite for every recorded edge", () => {
  const input = prerequisiteSplitInput();
  for (const edge of prerequisiteSplitEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.narrow?.includes(prerequisiteSplitSuite), edge);
  }
});

test("W1-T15296: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = prerequisiteSplitInput();
  for (const edge of prerequisiteSplitEdges) {
    const selection = selectAffectedSuites([edge], input);
    const { failures } = shadowRecord(selection, [prerequisiteSplitSuite], { [prerequisiteSplitSuite]: "failed" });
    assert.deepEqual(failures, [
      { file: prerequisiteSplitSuite, floor: "selected", narrow: "selected", retry: "failed" },
    ], edge);
  }
});

test("W1-T15296: the selector still selects every suite it selected before the repair", () => {
  const input = prerequisiteSplitInput();
  // Before the repair, the sweep suite was in the floor for every edge and in narrow when changed itself.
  const bothSuites = [prerequisiteSplitSuite, mainBeforeRebuildSuite].sort();
  for (const edge of prerequisiteSplitEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.deepEqual(selection.suites, bothSuites, edge);
    assert.deepEqual(selection.narrow, edge === mainBeforeRebuildSuite ? bothSuites : [prerequisiteSplitSuite], edge);
  }
});

const truncatedCoverageSuite = "test/a-truncated-child-coverage-report-does-not-fail-an-all-pass-shard.test.ts";
const emptyCoverageSuite = "test/an-empty-coverage-file-retries-the-shard-not-fails-it.test.ts";
const hungCoverageSuite = "test/ci/suites/a-hung-coverage-test-fails-by-name.test.ts";
const operatorReadModelSuite = "test/operator-agent-gets-read-the-read-model.test.ts";
const coverageShardEdges = [
  ".github/workflows/ci.yml",
  "scripts/test-tier-manifest.mjs",
  "scripts/test-with-retry.mjs",
  hungCoverageSuite,
  "test/helpers/operator-agent-corpus.ts",
  operatorReadModelSuite,
] as const;

function coverageShardInput(): AffectedSuitesInput {
  const files = new Map(
    [truncatedCoverageSuite, emptyCoverageSuite, ...coverageShardEdges.slice(1)].map(
      (file) => [file, readFileSync(join(REPO_ROOT, file), "utf8")],
    ),
  );
  return { files, pathReaders: [], packageRoot: REPO_ROOT };
}

test("W1-T13245: the selector covers the recorded suite for every recorded edge", async (t) => {
  const input = coverageShardInput();
  for (const edge of coverageShardEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      assert.equal(selection.fullRun, false);
      assert.ok(selection.suites.includes(truncatedCoverageSuite));
    });
  }
});

test("W1-T13245: the shadow record reads the recorded suite as selected for every recorded edge", async (t) => {
  const input = coverageShardInput();
  for (const edge of coverageShardEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      assert.deepEqual(shadowRecord(selection, [truncatedCoverageSuite], { [truncatedCoverageSuite]: "failed" }).failures, [
        { file: truncatedCoverageSuite, floor: "selected", retry: "failed" },
      ]);
    });
  }
});

test("W1-T13245: the selector still selects every suite it selected before the repair", () => {
  const input = coverageShardInput();
  // The old floor selected the hung-coverage suite for all six edges and the operator suite for its own two edges.
  for (const edge of coverageShardEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(hungCoverageSuite), edge);
    if (edge === "test/helpers/operator-agent-corpus.ts" || edge === operatorReadModelSuite) {
      assert.ok(selection.suites.includes(operatorReadModelSuite), edge);
    }
  }
});

const daemonLoopSyncSpawnSuite = "test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts";
const daemonLoopSyncSpawnEdges = [
  "docs/cli-reference.md",
  "docs/operator-guide.md",
  "src/lib/bakeoff-trigger.ts",
  "src/lib/cash-invoice-reconcile.ts",
  "src/run-task.ts",
  "test/help-renders-a-summary-not-a-paragraph.test.ts",
  "test/routing/an-open-weight-lead-waits-for-a-reconciled-invoice.test.ts",
] as const;

function daemonLoopSyncSpawnInput(): AffectedSuitesInput {
  const files = new Map<string, string>(daemonLoopSyncSpawnEdges.map((path) => [path, readFileSync(join(REPO_ROOT, path), "utf8")]));
  files.set(daemonLoopSyncSpawnSuite, readFileSync(join(REPO_ROOT, daemonLoopSyncSpawnSuite), "utf8"));
  return { files, pathReaders: [], packageRoot: REPO_ROOT };
}

const mergeTimeVerdictSuite = "test/gardeners/the-merge-time-verdict-counts-learnings-reach-and-house-layout.test.ts";
const fixProgressFailureSuite = "test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts";
const fixProgressFailureEdges = [
  "src/lib/config-gardener.ts",
  "src/lib/drain.ts",
  "src/lib/sweep.ts",
  "test/dispatch/an-expedited-task-is-admitted-past-the-wip-hold.test.ts",
  "test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts",
  "test/gardeners/the-config-gardener-reads-the-same-steps-once-gather-runs-owns-its-list.test.ts",
  "test/the-config-garden-step-check-makes-one-inventory-at-a-time.test.ts",
] as const;

function fixProgressFailureInput(): AffectedSuitesInput {
  const files = new Map([...fixProgressFailureEdges, fixProgressFailureSuite].map((path) => [
    path, readFileSync(join(REPO_ROOT, path), "utf8"),
  ]));
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T15293: the selector covers the recorded suite for every recorded edge", async (t) => {
  const input = fixProgressFailureInput();
  for (const edge of fixProgressFailureEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      assert.equal(selection.fullRun, false, edge);
      assert.ok(selection.suites.includes(fixProgressFailureSuite), `${edge}: floor`);
      assert.ok(selection.narrow?.includes(fixProgressFailureSuite), `${edge}: narrow`);
      assert.ok(!selection.recentOnly.narrow?.includes(fixProgressFailureSuite), `${edge}: structural selection`);
    });
  }
});

test("W1-T15293: the shadow record reads the recorded suite as selected for every recorded edge", async (t) => {
  const input = fixProgressFailureInput();
  for (const edge of fixProgressFailureEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      assert.deepEqual(shadowRecord(selection, [fixProgressFailureSuite], { [fixProgressFailureSuite]: "failed" }).failures, [
        { file: fixProgressFailureSuite, floor: "selected", narrow: "selected", retry: "failed" },
      ], edge);
    });
  }
});

test("W1-T15293: the selector still selects every suite it selected before the repair", () => {
  const input = fixProgressFailureInput();
  const [, , , expedited, taskResolution, gardener, inventory] = fixProgressFailureEdges;
  // Captured with this real-file input before the repair; narrow selected only changed tests.
  const priorFloor = [
    [gardener, inventory], [expedited], [expedited, fixProgressFailureSuite, taskResolution],
    [expedited], [taskResolution], [gardener], [inventory],
  ];
  fixProgressFailureEdges.forEach((edge, index) => {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    for (const suite of priorFloor[index]!) {
      assert.ok(selection.suites.includes(suite), `${edge}: preserve ${suite} in floor`);
    }
    if (edge.startsWith("test/")) assert.ok(selection.narrow?.includes(edge), `${edge}: preserve narrow`);
  });
});

const routingPolicyEstimateSuite = "test/routing/the-fleet-estimates-each-routing-policy-from-logged-probabilities.test.ts";
const routingPolicyEstimateEdges = [
  "src/cli/commands/review.ts",
  "src/cli/commands/sweep.ts",
  "src/lib/sweep.ts",
  "src/lib/tick-read-worker.ts",
  "test/review-status-pending.test.ts",
  "test/review/a-dead-owner-proof-holds-only-against-a-live-replacement.test.ts",
  "test/sweep/a-dead-review-claim-is-rerun-while-checks-are-pending.test.ts",
] as const;

function routingPolicyEstimateInput(): AffectedSuitesInput {
  const files = new Map([...routingPolicyEstimateEdges, routingPolicyEstimateSuite].map((path) => [
    path, readFileSync(join(REPO_ROOT, path), "utf8"),
  ]));
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T14257: the selector covers the recorded suite for every recorded edge", () => {
  const input = routingPolicyEstimateInput();
  for (const edge of routingPolicyEstimateEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(routingPolicyEstimateSuite), `${edge}: floor`);
    assert.ok(selection.narrow?.includes(routingPolicyEstimateSuite), `${edge}: narrow`);
    assert.ok(!selection.recentOnly.narrow?.includes(routingPolicyEstimateSuite), `${edge}: structural selection`);
  }
});

test("W1-T14257: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = routingPolicyEstimateInput();
  for (const edge of routingPolicyEstimateEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.deepEqual(shadowRecord(selection, [routingPolicyEstimateSuite], { [routingPolicyEstimateSuite]: "failed" }).failures, [
      { file: routingPolicyEstimateSuite, floor: "selected", narrow: "selected", retry: "failed" },
    ], edge);
  }
});

test("W1-T14257: the selector still selects every suite it selected before the repair", () => {
  const input = routingPolicyEstimateInput();
  const [, , , , pending, owner, claim] = routingPolicyEstimateEdges;
  // Captured from the unmodified selector with this same real-file input, before adding the edge.
  const priorFloor = [
    [owner, routingPolicyEstimateSuite, claim],
    [owner],
    [pending, owner, routingPolicyEstimateSuite, claim],
    [owner, routingPolicyEstimateSuite, claim],
    [pending], [owner], [claim],
  ];
  routingPolicyEstimateEdges.forEach((edge, index) => {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    for (const suite of priorFloor[index]!) {
      assert.ok(selection.suites.includes(suite), `${edge}: preserve ${suite} in floor`);
    }
    // Previously only changed tests were selected by narrow for this input.
    if (edge.startsWith("test/")) assert.ok(selection.narrow?.includes(edge), `${edge}: preserve narrow`);
  });
});

const mergeTimeVerdictEdges = [
  "src/lib/serve-read-deadline.ts",
  "src/lib/serve.ts",
  "test/console-api/serve/a-serve-read-past-its-deadline-is-ledgered-late-and-answered-stale-in-enforce.test.ts",
] as const;

function mergeTimeVerdictInput(): AffectedSuitesInput {
  const files = new Map<string, string>([...mergeTimeVerdictEdges, mergeTimeVerdictSuite].map((path) => [
    path,
    readFileSync(join(REPO_ROOT, path), "utf8"),
  ]));
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T13800: the selector covers the recorded suite for every recorded edge", () => {
  const input = mergeTimeVerdictInput();
  for (const edge of mergeTimeVerdictEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(mergeTimeVerdictSuite), `${edge} must select ${mergeTimeVerdictSuite}`);
    assert.ok(selection.narrow?.includes(mergeTimeVerdictSuite), `${edge} must select ${mergeTimeVerdictSuite} in narrow`);
  }
});

test("W1-T13800: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = mergeTimeVerdictInput();
  for (const edge of mergeTimeVerdictEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.deepEqual(shadowRecord(selection, [mergeTimeVerdictSuite], { [mergeTimeVerdictSuite]: "failed" }).failures, [
      { file: mergeTimeVerdictSuite, floor: "selected", narrow: "selected", retry: "failed" },
    ], edge);
  }
});

test("W1-T13800: the selector still selects every suite it selected before the repair", () => {
  const input = mergeTimeVerdictInput();
  const beforeRepair = new Map(input.files);
  beforeRepair.delete(mergeTimeVerdictSuite);
  const priorInput = { ...input, files: beforeRepair };
  for (const edge of mergeTimeVerdictEdges) {
    const prior = selectAffectedSuites([edge], priorInput);
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    for (const suite of prior.suites) assert.ok(selection.suites.includes(suite), `${edge} must keep selecting ${suite}`);
    assert.ok(prior.narrow, `${edge} must have a pre-repair narrow selection`);
    for (const suite of prior.narrow) assert.ok(selection.narrow?.includes(suite), `${edge} lost ${suite} from narrow`);
  }
});

test("W1-T13341: the selector covers the recorded suite for every recorded edge", () => {
  const input = daemonLoopSyncSpawnInput();
  for (const edge of daemonLoopSyncSpawnEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(daemonLoopSyncSpawnSuite), `${edge} must select ${daemonLoopSyncSpawnSuite}`);
  }
});

test("W1-T13341: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = daemonLoopSyncSpawnInput();
  for (const edge of daemonLoopSyncSpawnEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.deepEqual(shadowRecord(selection, [daemonLoopSyncSpawnSuite], { [daemonLoopSyncSpawnSuite]: "failed" }).failures, [
      { file: daemonLoopSyncSpawnSuite, floor: "selected", retry: "failed" },
    ], edge);
  }
});

test("W1-T13341: the selector still selects every suite it selected before the repair", () => {
  const input = daemonLoopSyncSpawnInput();
  const beforeRepair = new Map(input.files);
  beforeRepair.delete(daemonLoopSyncSpawnSuite);
  const priorInput = { ...input, files: beforeRepair };
  for (const edge of daemonLoopSyncSpawnEdges) {
    const prior = selectAffectedSuites([edge], priorInput);
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    for (const suite of prior.suites) assert.ok(selection.suites.includes(suite), `${edge} must keep selecting ${suite}`);
  }
});

test("W1-T13247: the selector covers the recorded suite for every recorded edge", async (t) => {
  const input = coverageShardInput();
  for (const edge of coverageShardEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      assert.equal(selection.fullRun, false);
      assert.ok(selection.suites.includes(emptyCoverageSuite));
    });
  }
});

test("W1-T13247: the shadow record reads the recorded suite as selected for every recorded edge", async (t) => {
  const input = coverageShardInput();
  for (const edge of coverageShardEdges) {
    await t.test(edge, () => {
      const selection = selectAffectedSuites([edge], input);
      assert.deepEqual(shadowRecord(selection, [emptyCoverageSuite], { [emptyCoverageSuite]: "failed" }).failures, [
        { file: emptyCoverageSuite, floor: "selected", retry: "failed" },
      ]);
    });
  }
});

test("W1-T13247: the selector still selects every suite it selected before the repair", async (t) => {
  const input = coverageShardInput();
  for (const edge of coverageShardEdges) {
    await t.test(edge, () => {
      const previousSuites = [truncatedCoverageSuite, hungCoverageSuite];
      if (edge === "test/helpers/operator-agent-corpus.ts" || edge === operatorReadModelSuite) {
        previousSuites.push(operatorReadModelSuite);
      }
      const selection = selectAffectedSuites([edge], input);
      assert.equal(selection.fullRun, false);
      const remaining = new Set(selection.suites);
      assert.ok(remaining.delete(emptyCoverageSuite), "the repaired suite is selected alongside the previous suites");
      for (const suite of previousSuites) {
        assert.ok(remaining.has(suite), `still selects ${suite}`);
      }
    });
  }
});

test("W1-T4404: the selector includes callers and path-reading suites of a changed module", () => {
  const sel = select(["src/a.ts"]);
  assert.equal(sel.fullRun, false);
  // b.test.ts reaches src/a.ts through src/b.ts (and TS's ".js" specifier); census.test.ts reads it.
  assert.deepEqual(sel.suites, ["test/b.test.ts", "test/census.test.ts"]);
  assert.ok(sel.reasons.includes("test/b.test.ts: reaches src/a.ts"));
  assert.ok(sel.reasons.includes("test/census.test.ts: reads a changed file by path"));
  // Falsifier: the import graph alone misses the census suite that greps the changed file. Without the path readers it
  // is found by the relative path it writes whole (W1-T18546), and no longer when it computes that path.
  assert.deepEqual(select(["src/a.ts"], { pathReaders: [] }).suites, ["test/b.test.ts", "test/census.test.ts"]);
  const computed = new Map(Object.entries({ ...TREE, "test/census.test.ts": 'await readFile(new URL(`../src/${name}.ts`, import.meta.url), "utf8");\n' }));
  assert.deepEqual(select(["src/a.ts"], { pathReaders: [], files: computed }).suites, ["test/b.test.ts"]);
  // A script a suite spawns by a joined path is an edge too; a changed suite selects itself.
  assert.deepEqual(select(["scripts/tool.mjs"]).suites, ["test/tool.test.ts"]);
  assert.deepEqual(select(["test/unrelated.test.ts"]).suites, ["test/unrelated.test.ts"]);
  // Recent failures stay selected; the narrow candidate swaps the graph for symbol reach.
  const narrow = select(["src/a.ts"], { recentFailures: ["test/unrelated.test.ts"], symbolSuites: ["test/b.test.ts"] });
  assert.ok(narrow.suites.includes("test/unrelated.test.ts"));
  assert.deepEqual(narrow.narrow, ["test/b.test.ts", "test/census.test.ts", "test/unrelated.test.ts"]);
  // Changed symbols come from the declarations a -U0 diff touches in the new tree.
  const diff = "+++ b/src/b.ts\n@@ -2 +2 @@\n-export const b = a;\n+export const b = a + 1;\n+++ b/docs/x.md\n@@ -1 +1 @@\n";
  assert.deepEqual(changedSymbols(diff, (p) => TREE[p]!), ["b"]);

  // On the REAL tree, with the production deps: a change to src/lib/tmp.ts reaches this very suite.
  const real = selectAffectedSuites(["src/lib/tmp.ts"], readAffectedSuitesInput(REPO_ROOT, ["src/lib/tmp.ts"]));
  assert.ok(real.suites.includes("test/the-affected-suite-selector-runs-in-shadow.test.ts"));
  assert.ok(real.suites.length > 100, "a module every suite's tmp helper imports reaches many suites");
});

test("W1-T4940: the declared-sender census is selected for each source-reading edge", () => {
  const suite = "test/every-message-names-one-declared-sender.test.ts";
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  for (const changed of ["src/lib/inbox-bakeoff.ts", "src/run-task.ts", "src/new-producer.ts"]) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
    assert.ok(selection.narrow?.includes(suite), `${changed} must select ${suite} in the narrow candidate`);
    assert.ok(selection.reasons.includes(`${suite}: reads a changed file by path`), changed);
    assert.deepEqual(selection.recentOnly, { floor: [], narrow: [] });
    assert.deepEqual(shadowRecord(selection, [suite]).failures, [
      { file: suite, floor: "selected", narrow: "selected" },
    ]);
  }
  for (const changed of [
    "docs/cli-reference.md",
    "test/help-renders-a-summary-not-a-paragraph.test.ts",
    "test/the-inbox-draft-lead-is-chosen-by-a-bake-off.test.ts",
    "scripts/tool.mjs",
    "src/not-typescript.js",
  ]) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(!selection.suites.includes(suite), `${changed} is outside the census population`);
    assert.ok(!selection.narrow?.includes(suite), changed);
  }
  const absent = selectAffectedSuites(["src/lib/inbox-bakeoff.ts"], {
    files: new Map(Object.entries(TREE)), pathReaders: [], symbolSuites: [],
  });
  assert.ok(!absent.suites.includes(suite), "a suite absent from the tree cannot be selected");
  assert.ok(!absent.narrow?.includes(suite), "the narrow candidate also excludes an absent suite");
});

test("the claims-check suite is selected for each recorded plan-validation edge", () => {
  const claimsCheck = "test/claims-check.test.ts";
  const files = new Map([...Object.entries(TREE), [claimsCheck, ""]]);
  for (const changed of [
    "src/lib/plan.ts",
    "src/run-task.ts",
    "test/one-bad-plan-shard-never-takes-the-daemon-down.test.ts",
  ]) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [] });
    assert.ok(selection.suites.includes(claimsCheck), `${changed} must select ${claimsCheck}`);
    assert.ok(selection.reasons.includes(`${claimsCheck}: reads a changed file by path`), changed);
  }
});

test("the run-task git-leaf suite is selected for each recorded edge", () => {
  const suite = "test/run-task-git-calls-into-a-worker-worktree-go-through-the-leaf.test.ts";
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  for (const changed of [
    "src/run-task.ts",
    "test/check-proof-grep-cause.test.ts",
    "test/check-proof-warns-when-its-target-differs-from-head.test.ts",
  ]) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [] });
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite}`);
  }
});

test("W1-T6924: the now-view rederivation suite is selected for each recorded miss edge", () => {
  const suite = "test/now-view-rederives-only-dirtied-tasks.test.ts";
  const edges = [
    "src/lib/read-model-db.ts",
    "test/read-model-readers-never-contend-with-the-writer.test.ts",
  ];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  const readMap: ReadMapInput = {
    map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
    drift: { distance: 0, changedSinceMap: [] },
  };
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
    assert.ok(selection.narrow?.includes(suite), `${changed} must select ${suite} in the narrow candidate`);
    assert.ok(selection.reasons.includes(`${suite}: reads a changed file by path`), changed);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [], readMap });
  assert.ok(!unrelated.suites.includes(suite), "an unrelated source change must not select the suite");
  const absent = selectAffectedSuites([edges[0]!], {
    files: new Map(Object.entries(TREE)), pathReaders: [], symbolSuites: [], readMap,
  });
  assert.ok(!absent.suites.includes(suite), "a suite absent from the tree cannot be selected");
});

for (const changed of [
  "src/lib/issue-revalidation-garden.ts",
  "src/lib/ledger-steps.ts",
  "src/lib/spend-rows.ts",
  "test/a-gardener-spend-read-requires-the-exact-parent-pass.test.ts",
  "test/the-issue-revalidation-garden-re-judges-every-open-issue.test.ts",
]) {
  test(`W1-T10535: the lifetime-history backstop suite is selected for ${changed}`, () => {
    const suite = "test/triage/lifetime-history-keeps-the-approved-identity-backstop.test.ts";
    const files = new Map([...Object.entries(TREE), [suite, ""], [changed, ""]]);
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });
    assert.equal(selection.fullRun, false);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
    assert.ok(selection.narrow?.includes(suite), `${changed} must select ${suite} in the narrow candidate`);
    assert.ok(!selectAffectedSuites(["src/a.ts"], { files, pathReaders: [] }).suites.includes(suite));
    files.delete(suite);
    assert.ok(!selectAffectedSuites([changed], { files, pathReaders: [] }).suites.includes(suite));
  });
}

for (const changed of [
  "src/lib/sweep.ts",
  "test/a-stalled-pr-stage-is-named-by-the-reason-it-kept-repeating.test.ts",
]) {
  test(`W1-T10546: the infrastructure re-run suite is selected for ${changed}`, () => {
    const suite = "test/a-plan-only-pr-red-only-on-a-ci-infrastructure-step-is-re-run.test.ts";
    const files = new Map([...Object.entries(TREE), [suite, ""], [changed, ""]]);
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });
    assert.equal(selection.fullRun, false);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
    assert.ok(selection.narrow?.includes(suite), `${changed} must select ${suite} in the narrow candidate`);
  });
}

for (const changed of [
  "src/lib/sweep.ts",
  "test/a-superseded-runs-rerun-never-overrides-the-newest-run.test.ts",
]) {
  test(`W1-T10644: the cancelled-check requeue suite is selected for ${changed}`, () => {
    const suite = "test/a-plan-only-pr-requeues-its-cancelled-check.test.ts";
    const files = new Map([...Object.entries(TREE), [suite, ""], [changed, ""]]);
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });
    assert.equal(selection.fullRun, false);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
    assert.ok(selection.narrow?.includes(suite), `${changed} must select ${suite} in the narrow candidate`);
    const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [] });
    assert.ok(!unrelated.suites.includes(suite), "an unrelated change must not select the suite");
    files.delete(suite);
    const absent = selectAffectedSuites([changed], { files, pathReaders: [] });
    assert.ok(!absent.suites.includes(suite), "a suite absent from the tree must not be selected");
  });
}

test("W1-T9511: the env-name suite is selected for each recorded miss edge", () => {
  const suite = "test/every-env-name-a-source-file-reads-is-registered.test.ts";
  const edges = [
    "src/lib/board-worker.ts",
    "src/lib/child-entry-argv.ts",
    "src/lib/read-model-slow-lane.ts",
    "src/lib/read-model-worker.ts",
    "src/lib/serve.ts",
    "src/lib/status.ts",
    "src/lib/worker-heaps.ts",
    "test/serve-starts-its-workers-from-current-worker-bundles.test.ts",
  ];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  const readMap: ReadMapInput = {
    map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
    drift: { distance: 0, changedSinceMap: [] },
  };
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
    assert.ok(selection.narrow?.includes(suite), `${changed} must select ${suite} in the narrow candidate`);
    assert.ok(selection.reasons.includes(`${suite}: reads a changed file by path`), changed);
    assert.deepEqual(selection.recentOnly, { floor: [], narrow: [] });
    assert.deepEqual(shadowRecord(selection, [suite]).failures, [
      { file: suite, floor: "selected", narrow: "selected" },
    ]);
    const absentFiles = new Map(files);
    absentFiles.delete(suite);
    const absent = selectAffectedSuites([changed], { files: absentFiles, pathReaders: [], symbolSuites: [], readMap });
    assert.ok(!absent.suites.includes(suite), changed);
    assert.ok(!absent.narrow?.includes(suite), changed);
  }
  // W1-T18961: the census reads every tracked src file, so a src change now selects it; a doc does not.
  const unrelated = selectAffectedSuites(["docs/unrelated-note.md"], { files, pathReaders: [], symbolSuites: [], readMap });
  assert.ok(!unrelated.suites.includes(suite));
  assert.ok(!unrelated.narrow?.includes(suite));
});

test("W1-T9275: the shard-sizing suite is selected for each recorded miss edge", () => {
  const suite = "test/every-lint-pass-sizes-a-shard-by-its-own-slug.test.ts";
  const edges = [
    "docs/review-gate.md",
    "src/lib/companion-paths.ts",
    "test/a-test-helper-is-the-concern-its-suites-accompany.test.ts",
    "test/the-one-concern-arm-never-adopted-the-shared-table.test.ts",
  ];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  const readMap: ReadMapInput = {
    map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
    drift: { distance: 0, changedSinceMap: [] },
  };
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
    assert.ok(selection.narrow?.includes(suite), `${changed} must select ${suite} in the narrow candidate`);
    assert.deepEqual(selection.recentOnly, { floor: [], narrow: [] });
    assert.deepEqual(shadowRecord(selection, [suite]).failures, [
      { file: suite, floor: "selected", narrow: "selected" },
    ]);
    const absentFiles = new Map(files);
    absentFiles.delete(suite);
    const absent = selectAffectedSuites([changed], { files: absentFiles, pathReaders: [], symbolSuites: [], readMap });
    assert.ok(!absent.suites.includes(suite), changed);
    assert.ok(!absent.narrow?.includes(suite), changed);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [], readMap });
  assert.ok(!unrelated.suites.includes(suite));
  assert.ok(!unrelated.narrow?.includes(suite));
});

for (const changed of ["src/lib/prompt-render.ts", "test/check-reviewer-unmet.test.ts"]) {
  test(`W1-T9562: the ci-friction file-admission suite is selected for ${changed}`, () => {
    const suite = "test/ci-friction-remedies-file-admission.test.ts";
    const files = new Map([...Object.entries(TREE), [suite, ""], [changed, "export {};\n"]]);
    const readMap: ReadMapInput = {
      map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
      drift: { distance: 0, changedSinceMap: [] },
    };
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
    assert.ok(selection.narrow?.includes(suite), `${changed} must select ${suite} in the narrow candidate`);
    assert.deepEqual(selection.recentOnly, { floor: [], narrow: [] });
    assert.deepEqual(shadowRecord(selection, [suite]).failures, [
      { file: suite, floor: "selected", narrow: "selected" },
    ]);
    const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.ok(!unrelated.suites.includes(suite));
    assert.ok(!unrelated.narrow?.includes(suite));
    files.delete(suite);
    const absent = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.ok(!absent.suites.includes(suite));
    assert.ok(!absent.narrow?.includes(suite));
  });
}

test("W1-T7212: the prompt-render suite is selected for each recorded miss edge", () => {
  const suite = "test/prompt-render.test.ts";
  const edges = [
    "src/lib/prompt-render.ts",
    "src/run-task.ts",
    "test/the-prerequisite-split-contract-has-no-optional-seam.test.ts",
  ];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  const readMap: ReadMapInput = {
    map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
    drift: { distance: 0, changedSinceMap: [] },
  };
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
    assert.ok(selection.reasons.includes(`${suite}: reads a changed file by path`), changed);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [], readMap });
  assert.ok(!unrelated.suites.includes(suite), "an unrelated source change must not select the suite");
  const absent = selectAffectedSuites([edges[0]!], {
    files: new Map(Object.entries(TREE)), pathReaders: [], symbolSuites: [], readMap,
  });
  assert.ok(!absent.suites.includes(suite), "a suite absent from the tree cannot be selected");
});

test("W1-T8471: the repo-layout suite is selected for each recorded miss edge", () => {
  const suite = "test/repo-layout.test.ts";
  const edges = [
    "src/lib/daemon.ts",
    "src/lib/loop-stall-profiler.ts",
    "src/lib/read-plane.ts",
    "test/an-unattributed-loop-stall-is-profiled-live.test.ts",
  ];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  const readMap: ReadMapInput = {
    map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
    drift: { distance: 0, changedSinceMap: [] },
  };
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [], readMap });
  assert.ok(!unrelated.suites.includes(suite), "an unrelated source change must not select the suite");
});

test("W1-T7475: the red-branch strike suite is selected for each recorded miss edge", () => {
  const suite = "test/a-red-branch-behind-its-base-spends-a-strike-first.test.ts";
  const edges = ["src/lib/sweep.ts", "test/the-sweep-reads-a-glossed-diff-coverage-line.test.ts"];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  const readMap: ReadMapInput = {
    map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
    drift: { distance: 0, changedSinceMap: [] },
  };
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [], readMap });
  assert.ok(!unrelated.suites.includes(suite), "an unrelated source change must not select the suite");
});

test("W1-T4894: the wall-clock bound suite is selected for each recorded miss edge", () => {
  const suite = "test/a-wall-clock-bound-declares-itself.test.ts";
  const edges = [
    "src/lib/board.ts",
    "src/lib/github-transport.ts",
    "src/lib/serve.ts",
    "src/lib/status.ts",
    "test/board-github-off-loop.test.ts",
  ];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  const readMap: ReadMapInput = {
    map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
    drift: { distance: 0, changedSinceMap: [] },
  };
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [], readMap });
  assert.ok(!unrelated.suites.includes(suite), "an unrelated source change must not select the suite");
});

test("W1-T4952: the status deadline suite is selected for each recorded miss edge", () => {
  const suite = "test/status-json-deadline.test.ts";
  const edges = ["docs/dep-review.md", "src/lib/dep-review.ts", "src/run-task.ts", "test/dep-review.test.ts"];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  const readMap: ReadMapInput = {
    map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
    drift: { distance: 0, changedSinceMap: [] },
  };
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [], readMap });
  assert.ok(!unrelated.suites.includes(suite), "an unrelated source change must not select the suite");
});

test("W1-T7703: the cost-of-delay suite is selected for each recorded miss edge", () => {
  const suite = "test/new-work-is-ordered-by-cost-of-delay.test.ts";
  const edges = [
    "src/lib/test-gardener.ts",
    "test/a-duration-adoption-waits-for-the-noise-to-settle.test.ts",
    "test/the-test-gardener-adopts-the-coverage-duration-ledger.test.ts",
    "test/the-test-suite-tends-itself.test.ts",
  ];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  const readMap: ReadMapInput = {
    map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
    drift: { distance: 0, changedSinceMap: [] },
  };
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [], readMap });
  assert.ok(!unrelated.suites.includes(suite), "an unrelated source change must not select the suite");
});

test("W1-T7763: the refusal-amendment suite is selected for each recorded miss edge", () => {
  const suite = "test/a-worker-refusal-becomes-a-plan-amendment.test.ts";
  const edges = [
    "src/lib/in-tree-budget.ts",
    "src/lib/plan-pr-emitter.ts",
    "test/a-starved-plan-pr-preflight-leg-times-out-and-is-asked-again.test.ts",
  ];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  const readMap: ReadMapInput = {
    map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
    drift: { distance: 0, changedSinceMap: [] },
  };
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [], readMap });
  assert.ok(!unrelated.suites.includes(suite), "an unrelated source change must not select the suite");
});

test("W1-T7766: the capped-repair suite is selected for each recorded miss edge", () => {
  const suite = "test/a-capped-pr-exhausts-repair-before-it-reaches-a-human.test.ts";
  const edges = [
    "src/lib/in-tree-budget.ts",
    "src/lib/plan-pr-emitter.ts",
    "test/a-starved-plan-pr-preflight-leg-times-out-and-is-asked-again.test.ts",
  ];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
    assert.ok(selection.narrow?.includes(suite), `${changed} must select ${suite} in the narrow candidate`);
    assert.deepEqual(selection.recentOnly, { floor: [], narrow: [] });
    assert.deepEqual(shadowRecord(selection, [suite]).failures, [
      { file: suite, floor: "selected", narrow: "selected" },
    ]);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [] });
  assert.ok(!unrelated.suites.includes(suite), "an unrelated change must not select the suite");
  assert.ok(!unrelated.narrow?.includes(suite));
  const absent = selectAffectedSuites([edges[0]!], {
    files: new Map(Object.entries(TREE)), pathReaders: [], symbolSuites: [],
  });
  assert.ok(!absent.suites.includes(suite), "a suite absent from the tree cannot be selected");
  assert.ok(!absent.narrow?.includes(suite));
});

const escalationRetirabilitySuite = "test/escalation-retirability.test.ts";
const escalationRetirabilityBaseline = [
  ["src/lib/sweep.ts", "test/a-plan-only-pr-requeues-its-cancelled-check.test.ts"],
  ["test/sweep/flow-other-not-positively-mergeable.test.ts", "test/sweep/flow-other-not-positively-mergeable.test.ts"],
] as const;
const escalationRetirabilityInput: AffectedSuitesInput = {
  files: new Map([
    ...Object.entries(TREE),
    ...escalationRetirabilityBaseline.flatMap(([edge, priorSuite]): [string, string][] => [[edge, ""], [priorSuite, ""]]),
    [escalationRetirabilitySuite, 'import "../src/lib/sweep.js";'],
  ]),
  pathReaders: [],
  symbolSuites: [],
};

test("W1-T13160: the selector covers the recorded suite for every recorded edge", () => {
  for (const [edge] of escalationRetirabilityBaseline) {
    const selection = selectAffectedSuites([edge], escalationRetirabilityInput);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.narrow?.includes(escalationRetirabilitySuite), edge);
  }

  const unrelated = selectAffectedSuites(["test/unrelated.test.ts"], escalationRetirabilityInput);
  assert.deepEqual(unrelated.narrow, ["test/unrelated.test.ts"]);

  const files = new Map(escalationRetirabilityInput.files);
  files.delete(escalationRetirabilitySuite);
  for (const [edge, priorSuite] of escalationRetirabilityBaseline) {
    const absent = selectAffectedSuites([edge], { ...escalationRetirabilityInput, files });
    assert.deepEqual(absent.narrow, [priorSuite], edge);
  }
});

test("W1-T13160: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  for (const [edge] of escalationRetirabilityBaseline) {
    const selection = selectAffectedSuites([edge], escalationRetirabilityInput);
    const { failures } = shadowRecord(selection, [escalationRetirabilitySuite], { [escalationRetirabilitySuite]: "failed" });
    assert.deepEqual(failures, [
      { file: escalationRetirabilitySuite, floor: "selected", narrow: "selected", retry: "failed" },
    ], edge);
  }
});

test("W1-T13160: the selector still selects every suite it selected before the repair", () => {
  for (const [edge, priorSuite] of escalationRetirabilityBaseline) {
    const selection = selectAffectedSuites([edge], escalationRetirabilityInput);
    const expected = [priorSuite, escalationRetirabilitySuite].sort();
    assert.deepEqual(selection.suites, expected, edge);
    assert.deepEqual(selection.narrow, expected, edge);
  }
});

const parkedPrSuite = "test/sweep/a-pull-request-that-needs-operator-input-is-never-parked.test.ts";
const flowMergeabilitySuite = "test/sweep/flow-other-not-positively-mergeable.test.ts";
const parkedPrEdges = ["src/lib/sweep.ts", flowMergeabilitySuite];
const parkedPrInput: AffectedSuitesInput = {
  ...escalationRetirabilityInput,
  files: new Map([
    ...escalationRetirabilityInput.files,
    [flowMergeabilitySuite, 'import { runSweep } from "#src/lib/sweep.js";'],
    [parkedPrSuite, 'import { runSweep } from "#src/lib/sweep.js";'],
  ]),
};

test("W1-T13161: the selector covers the recorded suite for every recorded edge", () => {
  for (const edge of parkedPrEdges) {
    const selection = selectAffectedSuites([edge], parkedPrInput);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.narrow?.includes(parkedPrSuite), edge);
  }

  const unrelated = selectAffectedSuites(["test/unrelated.test.ts"], parkedPrInput);
  assert.deepEqual(unrelated.narrow, ["test/unrelated.test.ts"]);

  const files = new Map(parkedPrInput.files);
  files.delete(parkedPrSuite);
  for (const edge of parkedPrEdges) {
    const selection = selectAffectedSuites([edge], { ...parkedPrInput, files });
    assert.ok(!selection.narrow?.includes(parkedPrSuite), edge);
  }
});

test("W1-T13161: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  for (const edge of parkedPrEdges) {
    const selection = selectAffectedSuites([edge], parkedPrInput);
    const { failures } = shadowRecord(selection, [parkedPrSuite], { [parkedPrSuite]: "failed" });
    assert.deepEqual(failures, [
      { file: parkedPrSuite, floor: "selected", narrow: "selected", retry: "failed" },
    ], edge);
  }
});

test("W1-T13161: the selector still selects every suite it selected before the repair", () => {
  for (const edge of parkedPrEdges) {
    const { suites, narrow } = selectAffectedSuites([edge], parkedPrInput);
    for (const prior of [escalationRetirabilitySuite, flowMergeabilitySuite]) {
      assert.ok(suites.includes(prior), `${edge} must retain ${prior} in the floor`);
    }
    assert.ok(narrow, edge);
    assert.ok(narrow.includes(escalationRetirabilitySuite), edge);
    if (edge === flowMergeabilitySuite) assert.ok(narrow.includes(flowMergeabilitySuite));
  }
});

const coverageRecoverySuite = "test/a-coverage-recovery-never-greens-a-failing-run.test.ts";
const coverageRecoveryBaseline = [
  [".github/workflows/ci.yml", [hungCoverageSuite]],
  ["scripts/test-tier-manifest.mjs", [hungCoverageSuite]],
  ["scripts/test-with-retry.mjs", [hungCoverageSuite]],
  [hungCoverageSuite, [hungCoverageSuite]],
  ["test/helpers/operator-agent-corpus.ts", [operatorReadModelSuite]],
  [operatorReadModelSuite, [operatorReadModelSuite]],
] as const;
const coverageRecoveryInput: AffectedSuitesInput = {
  files: new Map([
    ["scripts/test-tier-manifest.mjs", ""],
    ["scripts/test-with-retry.mjs", ""],
    ["test/helpers/operator-agent-corpus.ts", ""],
    [coverageRecoverySuite, 'new URL("../scripts/test-with-retry.mjs", import.meta.url);'],
    [hungCoverageSuite, [
      'import "#scripts/test-tier-manifest.mjs";',
      'import "#scripts/test-with-retry.mjs";',
      'readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");',
    ].join("\n")],
    [operatorReadModelSuite, 'import "#test/helpers/operator-agent-corpus.js";'],
  ]),
  pathReaders: [],
  symbolSuites: [],
};

test("W1-T13246: the selector covers the recorded suite for every recorded edge", () => {
  const missedEdges = coverageRecoveryBaseline.filter(([edge]) =>
    !selectAffectedSuites([edge], coverageRecoveryInput).suites.includes(coverageRecoverySuite));
  assert.deepEqual(missedEdges.map(([edge]) => edge), []);
});

test("W1-T13246: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const verdicts = coverageRecoveryBaseline.map(([edge]) => {
    const selection = selectAffectedSuites([edge], coverageRecoveryInput);
    const { failures } = shadowRecord(selection, [coverageRecoverySuite], { [coverageRecoverySuite]: "failed" });
    return { edge, failure: failures[0] };
  });
  assert.deepEqual(verdicts, coverageRecoveryBaseline.map(([edge]) => ({
    edge, failure: { file: coverageRecoverySuite, floor: "selected", narrow: "selected", retry: "failed" },
  })));
});

test("W1-T13246: the selector still selects every suite it selected before the repair", () => {
  for (const [edge, priorSuites] of coverageRecoveryBaseline) {
    const { fullRun, suites } = selectAffectedSuites([edge], coverageRecoveryInput);
    assert.equal(fullRun, false, edge);
    assert.deepEqual(suites, [...priorSuites, coverageRecoverySuite].sort(), edge);
  }
});

test("W1-T6751: the precheck census is selected for each recorded miss edge", () => {
  const census = "test/every-ci-census-is-asked-before-the-push.test.ts";
  const edges = [
    "scripts/affected-reach-baseline.json",
    "src/lib/affected-suites.ts",
    "test/the-affected-suite-reach-ratchet.test.ts",
  ];
  const files = new Map([...Object.entries(TREE), [census, ""]]);
  const readMap: ReadMapInput = {
    map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
    drift: { distance: 0, changedSinceMap: [] },
  };
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(census), `${changed} must select ${census} in the floor`);
    assert.ok(selection.narrow?.includes(census), `${changed} must select ${census} in the narrow candidate`);
  }
  const absent = selectAffectedSuites([edges[1]!], {
    files: new Map(Object.entries(TREE)), pathReaders: [], symbolSuites: [], readMap,
  });
  assert.ok(!absent.suites.includes(census), "a suite absent from the tree cannot be selected");
  assert.ok(!absent.narrow?.includes(census), "the narrow candidate also excludes an absent suite");
});

test("W1-T9588: the shipped-detector suite is selected for each recorded miss edge", () => {
  const suite = "test/a-shipped-detector-exits-one-and-is-wired-to-nothing.test.ts";
  const edges = [
    "src/lib/ledger.ts",
    "src/lib/operator-interventions.ts",
    "src/lib/replay-harness.ts",
    "src/lib/run-child.ts",
    "src/run-child-main.ts",
    "src/run-task.ts",
    "test/a-build-run-executes-in-a-detached-child.test.ts",
    "test/run-child-shadow-a-probe-child-records-what-a-run-child-costs.test.ts",
  ];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [] });
  assert.ok(!unrelated.suites.includes(suite), "an unrelated change must not select the suite");
  const absent = selectAffectedSuites([edges[0]!], { files: new Map(Object.entries(TREE)), pathReaders: [], symbolSuites: [] });
  assert.ok(!absent.suites.includes(suite), "a suite absent from the tree cannot be selected");
});

test("W1-T10356: the baked-supervisor-inputs suite is selected for each recorded miss edge", () => {
  const suite = "test/baked-supervisor-inputs.test.ts";
  const edges = ["src/lib/ledger.ts", "src/lib/state-backup-engine-links.ts", "test/state-backup.test.ts"];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [] });
  assert.ok(!unrelated.suites.includes(suite), "an unrelated change must not select the suite");
  const absent = selectAffectedSuites([edges[0]!], { files: new Map(Object.entries(TREE)), pathReaders: [], symbolSuites: [] });
  assert.ok(!absent.suites.includes(suite), "a suite absent from the tree cannot be selected");
});

test("W1-T10505: the preflight-phase-integration suite is selected for each recorded miss edge", () => {
  const suite = "test/github/preflight-phase-integration.test.ts";
  const edges = [
    "scripts/comment-load-baseline.json",
    "src/lib/commit-message.ts",
    "test/a-harness-checkpoint-commit-never-fails-the-preopen-gate.test.ts",
    "test/preflight.test.ts",
  ];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [] });
  assert.ok(!unrelated.suites.includes(suite), "an unrelated change must not select the suite");
  const absent = selectAffectedSuites([edges[0]!], { files: new Map(Object.entries(TREE)), pathReaders: [], symbolSuites: [] });
  assert.ok(!absent.suites.includes(suite), "a suite absent from the tree cannot be selected");
});

test("W1-T10506: the unreadable commit range suite is selected for each recorded miss edge", async (t) => {
  const suite = "test/an-unreadable-commit-range-is-not-an-empty-emitter-pass.test.ts";
  const edges = [
    "scripts/comment-load-baseline.json",
    "src/lib/commit-message.ts",
    "test/a-harness-checkpoint-commit-never-fails-the-preopen-gate.test.ts",
    "test/preflight.test.ts",
  ];
  const filesWithoutSuite = new Map(Object.entries(TREE));
  for (const edge of edges) filesWithoutSuite.set(edge, "");
  const selectorInput = { files: new Map([...filesWithoutSuite, [suite, ""]]), pathReaders: [] };
  for (const changed of edges) {
    await t.test(changed, () => {
      const selection = selectAffectedSuites([changed], selectorInput);
      assert.equal(selection.fullRun, false);
      assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
    });
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], selectorInput);
  assert.ok(!unrelated.suites.includes(suite), "an unrelated change must not select the suite");
  const absent = selectAffectedSuites(["src/lib/commit-message.ts"], { ...selectorInput, files: filesWithoutSuite });
  assert.equal(absent.fullRun, false);
  assert.ok(!absent.suites.includes(suite), "a suite absent from the tree cannot be selected");
});

test("W1-T10557: the console Claude login suite is selected for each recorded miss edge", async (t) => {
  const suite = "test/routing/the-console-claude-login-reaches-the-fleet-store.test.ts";
  const sourceEdges = [
    "src/lib/account-usage.ts",
    "src/lib/provider-auth-sessions.ts",
    "src/lib/worker-home.ts",
  ];
  const siblingEdges = [
    "test/routing/a-console-claude-swap-names-the-account-it-switched-to.test.ts",
    "test/routing/the-console-signs-the-fleet-into-claude.test.ts",
  ];
  // Use the real imports so the source edges exercise the graph as they do in CI.
  const files = new Map(Object.entries(TREE));
  for (const file of [suite, ...sourceEdges, ...siblingEdges]) {
    files.set(file, readFileSync(join(REPO_ROOT, file), "utf8"));
  }
  const selectorInput: AffectedSuitesInput = {
    files,
    pathReaders: [],
    packageRoot: REPO_ROOT,
  };
  for (const changed of [...sourceEdges, ...siblingEdges]) {
    await t.test(changed, () => {
      const selection = selectAffectedSuites([changed], selectorInput);
      assert.equal(selection.fullRun, false);
      assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
      const reason = sourceEdges.includes(changed) ? `reaches ${changed}` : "reads a changed file by path";
      assert.ok(selection.reasons.includes(`${suite}: ${reason}`));
    });
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], selectorInput);
  assert.equal(unrelated.fullRun, false);
  assert.ok(!unrelated.suites.includes(suite), "an unrelated change must not select the suite");
  files.delete(suite);
  const absent = selectAffectedSuites([siblingEdges[0]!], selectorInput);
  assert.equal(absent.fullRun, false);
  assert.ok(!absent.suites.includes(suite), "a suite absent from the tree cannot be selected");
});

test("W1-T10111: the resolver-divergence suite is selected for each recorded miss edge", () => {
  const suite = "test/resolver-divergence-detector.test.ts";
  const edges = ["src/lib/proof-amendment.ts", "src/run-task.ts"];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  for (const changed of edges) {
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [] });
  assert.ok(!unrelated.suites.includes(suite), "an unrelated change must not select the suite");
  const absent = selectAffectedSuites([edges[0]!], { files: new Map(Object.entries(TREE)), pathReaders: [], symbolSuites: [] });
  assert.ok(!absent.suites.includes(suite), "a suite absent from the tree cannot be selected");
});

test("W1-T10183: the narrow selector includes the run-task suite for each recorded miss edge", () => {
  const suite = "test/run-task.test.ts";
  const edges = [
    "docs/security-merge-policy.md",
    "src/lib/security-merge-admission.ts",
    "test/security-merge-admission.test.ts",
    "test/security-merge-effectors.test.ts",
  ];
  const files = new Map(Object.entries(TREE));
  for (const edge of edges) files.set(edge, "");
  files.set(suite, "");
  const input = { files, pathReaders: [], symbolSuites: [] };

  for (const changed of edges) {
    const selection = selectAffectedSuites([changed], input);
    assert.equal(selection.fullRun, false, changed);
    assert.deepEqual(shadowRecord(selection, [suite]).failures, [
      { file: suite, floor: "selected", narrow: "selected" },
    ], changed);
  }

  const unrelated = selectAffectedSuites(["src/a.ts"], input);
  assert.ok(!unrelated.suites.includes(suite));
  assert.ok(!unrelated.narrow?.includes(suite));
  files.delete(suite);
  const absent = selectAffectedSuites([edges[0]!], input);
  assert.ok(!absent.suites.includes(suite));
  assert.ok(!absent.narrow?.includes(suite));
});

test("W1-T10286: the narrow selector includes the garden due-interval suite for each recorded miss edge", () => {
  const suite = "test/a-deferred-garden-ages-against-its-own-due-interval.test.ts";
  const edges = [
    "src/lib/host-memory-admission.ts",
    "test/a-deferred-garden-child-gains-priority-the-longer-it-waits.test.ts",
    "test/an-enforced-memory-budget-waits-in-priority-order.test.ts",
  ];
  const files = new Map(Object.entries(TREE));
  for (const edge of edges) files.set(edge, "");
  files.set(suite, "");
  const input = { files, pathReaders: [], symbolSuites: [] };

  for (const changed of edges) {
    const selection = selectAffectedSuites([changed], input);
    assert.equal(selection.fullRun, false, changed);
    assert.deepEqual(shadowRecord(selection, [suite]).failures, [
      { file: suite, floor: "selected", narrow: "selected" },
    ], changed);
  }

  const unrelated = selectAffectedSuites(["src/a.ts"], input);
  assert.ok(!unrelated.suites.includes(suite));
  assert.ok(!unrelated.narrow?.includes(suite));
  files.delete(suite);
  const absent = selectAffectedSuites([edges[0]!], input);
  assert.ok(!absent.suites.includes(suite));
  assert.ok(!absent.narrow?.includes(suite));
});

test("W1-T10330: the narrow selector includes the busy-primary recycle suite for each recorded miss edge", () => {
  const suite = "test/a-busy-primary-reaches-its-image-recycle.test.ts";
  const edges = ["src/lib/ledger.ts", "src/lib/state-backup-engine-links.ts", "test/state-backup.test.ts"];
  const files = new Map(Object.entries(TREE));
  for (const edge of edges) files.set(edge, "");
  files.set(suite, "");
  const input = { files, pathReaders: [], symbolSuites: [] };

  for (const changed of edges) {
    const selection = selectAffectedSuites([changed], input);
    assert.equal(selection.fullRun, false, changed);
    assert.deepEqual(shadowRecord(selection, [suite]).failures, [
      { file: suite, floor: "selected", narrow: "selected" },
    ], changed);
  }

  const unrelated = selectAffectedSuites(["src/a.ts"], input);
  assert.ok(!unrelated.suites.includes(suite));
  assert.ok(!unrelated.narrow?.includes(suite));
  files.delete(suite);
  const absent = selectAffectedSuites([edges[0]!], input);
  assert.ok(!absent.suites.includes(suite));
  assert.ok(!absent.narrow?.includes(suite));
});

test("W1-T10323: the scout writer suite is selected for each recorded miss edge", () => {
  const suite = "test/the-scout-declares-the-writer-of-its-symptom.test.ts";
  const edges = ["src/lib/scout-gardener.ts", "test/scout-inbox-draft-escalated.test.ts"];
  const files = new Map(Object.entries(TREE));
  for (const edge of edges) files.set(edge, "");
  files.set(suite, "");
  const input = { files, pathReaders: [], symbolSuites: [] };

  for (const changed of edges) {
    const selection = selectAffectedSuites([changed], input);
    assert.equal(selection.fullRun, false, changed);
    assert.deepEqual(shadowRecord(selection, [suite]).failures, [
      { file: suite, floor: "selected", narrow: "selected" },
    ], changed);
  }

  const unrelated = selectAffectedSuites(["src/a.ts"], input);
  assert.ok(!unrelated.suites.includes(suite));
  assert.ok(!unrelated.narrow?.includes(suite));
  files.delete(suite);
  const absent = selectAffectedSuites([edges[0]!], input);
  assert.ok(!absent.suites.includes(suite));
  assert.ok(!absent.narrow?.includes(suite));
});

test("W1-T4404: a config or lockfile change selects the full suite", () => {
  for (const file of ["package.json", "package-lock.json", "tsconfig.json", ".github/workflows/ci.yml", "test/helpers/git-repo.ts", "test/fixtures/x.json", ".nvmrc"]) {
    const sel = select(["src/a.ts", file]);
    assert.equal(sel.fullRun, true, file);
    assert.deepEqual(sel.suites, []);
    assert.match(sel.reasons[0]!, new RegExp(`full run: ${file.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`));
  }
  // The controls: modelled areas select, they do not force a full run.
  for (const file of ["src/a.ts", "scripts/tool.mjs", "test/b.test.ts", "docs/x.md", "plan/tasks.d/x.yaml", "README.md", "bin/rmd"]) {
    assert.equal(fullRunTrigger([file]), undefined, file);
  }
  // A selector that cannot read its input runs everything rather than guessing narrower.
  const broken = affectedSelectionOrFull(["src/a.ts"], () => { throw new Error("git ls-files failed"); });
  assert.equal(broken.fullRun, true);
  assert.match(broken.reasons[0]!, /could not read its input — git ls-files failed/);
  // Reading a real repo: a tracked file gone from disk (ENOENT) imports nothing and is skipped, while
  // any other read failure (here EISDIR: a directory where a tracked file was) is real and becomes a
  // named full run.
  const repo = gitRepo({ kind: "w1t4404" });
  mkdirSync(join(repo.dir, "src"));
  for (const f of ["src/a.ts", "src/b.ts"]) writeFileSync(join(repo.dir, f), TREE[f]!);
  repo.git("add", "src");
  repo.git("commit", "-qm", "fixture");
  mkdirSync(join(repo.dir, "test")); // the HARNESS's listings read this tree's test/ as data
  rmSync(join(repo.dir, "src/a.ts"));
  assert.deepEqual([...readAffectedSuitesInput(repo.dir, ["src/b.ts"]).files.keys()], ["src/b.ts"]);
  rmSync(join(repo.dir, "src/b.ts"));
  mkdirSync(join(repo.dir, "src/b.ts"));
  const unreadable = affectedSelectionOrFull(["src/b.ts"], () => readAffectedSuitesInput(repo.dir, ["src/b.ts"]));
  assert.equal(unreadable.fullRun, true);
  assert.match(unreadable.reasons[0]!, /EISDIR/);
  const gone = (code: string) => (p: string) => {
    if (p === "src/b.ts") throw Object.assign(new Error(`${code} src/b.ts`), { code });
    return TREE[p]!;
  };
  assert.deepEqual(changedSymbols("+++ b/src/b.ts\n@@ -1 +1 @@\n", gone("ENOENT")), []);
  assert.throws(() => changedSymbols("+++ b/src/b.ts\n@@ -1 +1 @@\n", gone("EACCES")), /EACCES/);
});

test("W1-T4404: shadow mode records each real failure as selected or missed and skips nothing", () => {
  const sel = select(["src/a.ts"], { symbolSuites: ["test/b.test.ts"] });
  const record = shadowRecord(sel, ["test/census.test.ts", "test/unrelated.test.ts", "test/census.test.ts"]);
  assert.deepEqual(record.failures, [
    { file: "test/census.test.ts", floor: "selected", narrow: "selected" },
    { file: "test/unrelated.test.ts", floor: "missed", narrow: "missed" },
  ]);
  // A full-run selection misses nothing.
  const full = shadowRecord(select(["package.json"]), ["test/unrelated.test.ts"]);
  assert.deepEqual(full.failures, [{ file: "test/unrelated.test.ts", floor: "selected" }]);

  // The real CLI, on the real tree: reads failures from a TAP log and prints the record; exit 0.
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t4404-`));
  writeFileSync(join(dir, "changed.txt"), "src/lib/tmp.ts\ndocs/comment-standard.md\n");
  writeFileSync(join(dir, "change.diff"), "+++ b/src/lib/tmp.ts\n@@ -1 +1 @@\n");
  writeFileSync(join(dir, "recent.txt"), "test/the-affected-suite-selector-runs-in-shadow.test.ts\n");
  writeFileSync(join(dir, "fail.log"), `not ok 1 - x\n  ---\n  location: '${REPO_ROOT}/test/the-affected-suite-selector-runs-in-shadow.test.ts:1:1'\n  ...\n`);
  const cli = spawnSync(process.execPath, ["--import", "tsx", join(REPO_ROOT, "scripts/select-affected-suites.mjs"), "--changed-files", join(dir, "changed.txt"), "--diff", join(dir, "change.diff"), "--recent-failures", join(dir, "recent.txt"), "--failed-from", join(dir, "fail.log")], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: { ...process.env, GITHUB_STEP_SUMMARY: join(dir, "summary.md") },
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /SHADOW — nothing skipped/);
  const json = JSON.parse(/^AFFECTED-SUITES-SHADOW: (.*)$/m.exec(cli.stdout)![1]!);
  // With a diff the narrow candidate is measured too; a recent failure stays in both selections.
  assert.deepEqual(json.failures, [{ file: "test/the-affected-suite-selector-runs-in-shadow.test.ts", floor: "selected", narrow: "selected" }]);
  assert.ok(json.narrowSize > 0 && json.narrowSize <= json.floorSize, `narrow ${json.narrowSize} vs floor ${json.floorSize}`);
  assert.match(readFileSync(join(dir, "summary.md"), "utf8"), /W1-T4404 affected-suite selector/);
  const usage = spawnSync(process.execPath, ["--import", "tsx", join(REPO_ROOT, "scripts/select-affected-suites.mjs")], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(usage.status, 2);

  // In CI the selector runs AFTER the full suite in the coverage step, and its own failure cannot
  // change the step's verdict: drive the real step with a stub node whose selector call fails.
  const doc = parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }> };
  const body = doc.jobs["coverage-ratchet"]!.steps.find((s) => s.name?.startsWith("Test with coverage"))!.run!;
  const step = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t4404-step-`));
  mkdirSync(join(step, "bin"));
  writeFileSync(
    join(step, "bin", "node"),
    `#!/usr/bin/env bash
echo "$*" >> "${step}/calls.log"
case "$*" in
  *--select-all*) echo "test/x.test.ts" ;;
  *test-with-retry.mjs*) mkdir -p coverage/raw; echo "SF:src/x.ts" > coverage/lcov.info; echo "{}" > coverage/raw/coverage-1.json; echo "# tests 1" ;;
  *select-affected-suites.mjs*) exit 3 ;;
esac
`,
  );
  chmodSync(join(step, "bin", "node"), 0o755);
  writeFileSync(join(step, "changed-files.txt"), "src/lib/tmp.ts\n");
  const mapfileCompat = 'if ! type mapfile >/dev/null 2>&1; then\nmapfile() {\n  local _flag="$1" _name="$2" _line\n  eval "${_name}=()"\n  while IFS= read -r _line; do\n    eval "${_name}+=(\\"${_line}\\")"\n  done\n}\nfi\n';
  writeFileSync(join(step, "run.sh"), mapfileCompat + body.replaceAll("${{ steps.classify.outputs.class }}", "SOURCE").replaceAll("${{ matrix.shard }}", "1"));
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", join(step, "run.sh")], {
    cwd: step,
    encoding: "utf8",
    env: { ...process.env, PATH: `${join(step, "bin")}:${process.env.PATH}`, GITHUB_EVENT_NAME: "pull_request", GITHUB_STEP_SUMMARY: join(step, "summary.md"), RUNNER_TEMP: step },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const calls = readFileSync(join(step, "calls.log"), "utf8").split("\n");
  const fullSuite = calls.findIndex((c) => c.includes("test-with-retry.mjs --coverage-first-pass"));
  const shadow = calls.findIndex((c) => c.includes("select-affected-suites.mjs --changed-files changed-files.txt"));
  assert.ok(fullSuite >= 0 && shadow > fullSuite, "the full suite runs, and the shadow selector only after it");
  assert.match(r.stdout, /the shadow selector itself failed; nothing depends on it/);

  // Preflight reports the same selection and never narrows its own run.
  const pf = affectedSuitesStep(REPO_ROOT, ["package.json"]);
  assert.equal(pf.ok, true);
  assert.match(pf.detail, /would run the FULL suite \(full run: package\.json/);
  const pfBroken = affectedSuitesStep(REPO_ROOT, ["src/a.ts"], () => { throw new Error("no git"); });
  assert.equal(pfBroken.ok, true);
  assert.match(pfBroken.detail, /could not read its input \(no git\); it would run the FULL suite/);
  assert.match(affectedSuitesStep(REPO_ROOT, ["src/a.ts"], () => input(["src/a.ts"])).detail, /would run 2 suite\(s\); this mode still runs everything/);
});

test("the open-weight probe suite is selected in the narrow arm for each recorded miss edge (run 41111628169)", () => {
  const suite = "test/openweight-probe.test.ts";
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  const readMap: ReadMapInput = {
    map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
    drift: { distance: 0, changedSinceMap: [] },
  };
  for (const changed of ["src/lib/worker-provider.ts", "scripts/openweight-probe.mjs"]) {
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.narrow?.includes(suite), `${changed} must select ${suite} in the narrow arm`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [], readMap });
  assert.ok(!unrelated.narrow?.includes(suite), "an unrelated source change must not select the suite");
});

test("the reviewer-only proof failure suite is selected in the narrow arm for each recorded miss edge (run 38695464139)", () => {
  const suite = "test/a-reviewer-only-proof-failure-reaches-the-fix-worker.test.ts";
  const edges = ["src/lib/proofExecutor.ts", "src/lib/review.ts", "test/proof-failure-tail-bounded-redacted.test.ts", "test/proof-failure-tail-recorded-on-verdict.test.ts"];
  const files = new Map([...Object.entries(TREE), [suite, ""], ...edges.map((e): [string, string] => [e, ""])]);
  const readMap: ReadMapInput = {
    map: { format: READ_MAP_FORMAT, sha: "main", suites: [], reads: {}, listed: {}, unknownDescriptorSuites: [] },
    drift: { distance: 0, changedSinceMap: [] },
  };
  for (const changed of edges) {
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [], readMap });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.narrow?.includes(suite), `${changed} must select ${suite} in the narrow arm`);
  }
});

test("W1-T9666: the ci-friction no-owner suite is selected for each recorded miss edge (run 38752153481)", () => {
  const suite = "test/a-ci-friction-cause-owned-by-a-test-alone-escalates-as-no-owner.test.ts";
  const edges = [
    "src/lib/pr-blocker.ts",
    "src/lib/sweep.ts",
    "test/a-security-arm-refusal-names-its-hold.test.ts",
    "test/every-open-pr-names-one-blocker-and-its-owner.test.ts",
  ];
  const files = new Map([...Object.entries(TREE), [suite, ""]]);
  for (const changed of edges) {
    if (changed.startsWith("test/")) files.set(changed, "export {};\n");
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed} must select ${suite} in the floor`);
  }
});

const triagePlanDepsSuite = "test/triage-plan-deps-seam.test.ts";
const triagePlanDepsEdges = [
  "src/lib/github-http-read.ts",
  "src/lib/github-transport.ts",
  "test/github/a-repeated-github-read-sends-its-etag.test.ts",
  "test/github/an-unchanged-github-read-costs-none-of-the-rate-limit.test.ts",
  "test/github/daemon-github-reads-share-one-in-process-client.test.ts",
];
/** The fixture tree plus the recorded suite and edges; the suite imports nothing, so only its rule selects it. */
const triagePlanDepsFiles = (extra: Record<string, string> = {}) => new Map(Object.entries({
  ...TREE,
  [triagePlanDepsSuite]: "",
  ...Object.fromEntries(triagePlanDepsEdges.map((edge) => [edge, "export {};\n"])),
  ...extra,
}));
const selectTriagePlanDeps = (changed: string, files = triagePlanDepsFiles()) =>
  selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });

test("W1-T13718: the selector covers the recorded suite for every recorded edge", () => {
  for (const edge of triagePlanDepsEdges) {
    const selection = selectTriagePlanDeps(edge);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(triagePlanDepsSuite), `${edge} must select the suite in the floor`);
    assert.ok(selection.narrow?.includes(triagePlanDepsSuite), `${edge} must select the suite in the narrow arm`);
  }
  assert.ok(!selectTriagePlanDeps("src/a.ts").narrow?.includes(triagePlanDepsSuite), "an unrelated change must not select it");
});

test("W1-T13718: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  for (const edge of triagePlanDepsEdges) {
    assert.deepEqual(shadowRecord(selectTriagePlanDeps(edge), [triagePlanDepsSuite]).failures, [
      { file: triagePlanDepsSuite, floor: "selected", narrow: "selected" },
    ], edge);
  }
});

test("W1-T13718: the selector still selects every suite it selected before the repair", () => {
  // An importer of both source edges, and the suite an earlier hand-written rule already ties to the transport.
  const importer = "test/github-importer.test.ts";
  const wallClock = "test/a-wall-clock-bound-declares-itself.test.ts";
  const files = triagePlanDepsFiles({
    "src/lib/github-http-read.ts": "export const read = 1;\n",
    "src/lib/github-transport.ts": "export const transport = 1;\n",
    [importer]: 'import "../src/lib/github-http-read.js";\nimport "../src/lib/github-transport.js";\n',
    [wallClock]: "",
  });
  const withoutRepair = new Map(files);
  withoutRepair.delete(triagePlanDepsSuite); // the rule is inert without its suite: the pre-repair selection
  for (const edge of triagePlanDepsEdges) {
    const before = selectTriagePlanDeps(edge, withoutRepair);
    const after = selectTriagePlanDeps(edge, files);
    const added = (suites: readonly string[]) => [...new Set([...suites, triagePlanDepsSuite])].sort();
    assert.deepEqual(after.suites, added(before.suites), edge);
    assert.deepEqual(after.narrow, added(before.narrow ?? []), edge);
  }
  assert.ok(selectTriagePlanDeps("src/lib/github-transport.ts", files).narrow?.includes(wallClock));
  for (const edge of triagePlanDepsEdges.slice(0, 2)) {
    assert.ok(selectTriagePlanDeps(edge, files).suites.includes(importer), edge);
  }
});

const codexSolSuite = "test/routing/the-codex-sol-seats-lead-with-gpt-6-2-sol.test.ts";
const cashDeploymentSuite = "test/a-cash-deployment-is-priced-shaped-and-bounded.test.ts";
const terraRouterSuite = "test/routing/terra61-router-switch.test.ts";
// Capture the prior selections from this fixture before adding the Codex Sol edges.
const codexSolEdges = [
  { path: ".remudero/mounts.yaml", floor: [cashDeploymentSuite], narrow: [cashDeploymentSuite] },
  { path: "src/lib/cash-responses.ts", floor: [cashDeploymentSuite, terraRouterSuite, codexSolSuite], narrow: [] },
  { path: "src/lib/inbox-bakeoff.ts", floor: [terraRouterSuite], narrow: [] },
  { path: "src/lib/worker-provider.ts", floor: [cashDeploymentSuite, terraRouterSuite, codexSolSuite], narrow: [] },
  { path: "src/lib/worker.ts", floor: [terraRouterSuite], narrow: [] },
  { path: cashDeploymentSuite, floor: [cashDeploymentSuite], narrow: [cashDeploymentSuite] },
  { path: terraRouterSuite, floor: [terraRouterSuite], narrow: [terraRouterSuite] },
];

function codexSolSelectorInput(): AffectedSuitesInput {
  const code = codexSolEdges.map(({ path }) => path).filter((path) => path.endsWith(".ts"));
  const files = new Map([codexSolSuite, ...code].map((path) => [path, readFileSync(join(REPO_ROOT, path), "utf8")]));
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T13655: the selector covers the recorded suite for every recorded edge", async (t) => {
  const input = codexSolSelectorInput();
  for (const { path } of codexSolEdges) {
    await t.test(path, () => {
      const selection = selectAffectedSuites([path], input);
      assert.equal(selection.fullRun, false);
      assert.ok(selection.narrow?.includes(codexSolSuite));
    });
  }
});

test("W1-T13655: the shadow record reads the recorded suite as selected for every recorded edge", async (t) => {
  const input = codexSolSelectorInput();
  for (const { path } of codexSolEdges) {
    await t.test(path, () => {
      const selection = selectAffectedSuites([path], input);
      const { failures } = shadowRecord(selection, [codexSolSuite], { [codexSolSuite]: "failed" });
      assert.deepEqual(failures, [{ file: codexSolSuite, floor: "selected", narrow: "selected", retry: "failed" }]);
    });
  }
});

test("W1-T13655: the selector still selects every suite it selected before the repair", () => {
  const input = codexSolSelectorInput();
  for (const { path, floor, narrow } of codexSolEdges) {
    const selection = selectAffectedSuites([path], input);
    assert.equal(selection.fullRun, false, path);
    for (const suite of floor) assert.ok(selection.suites.includes(suite), `${path} lost ${suite} from the floor`);
    for (const suite of narrow) assert.ok(selection.narrow?.includes(suite), `${path} lost ${suite} from narrow`);
  }
});

const syncGitLeafSuite = "test/no-daemon-loop-path-calls-the-synchronous-worktree-git-leaf.test.ts";
const syncGitLeafEdges = ["src/run-task.ts", "test/deploy-run-freshness-exempt.test.ts"];
/** The fixture tree plus the recorded suite and edges; the suite imports nothing, so only its rule selects it. */
const syncGitLeafFiles = (extra: Record<string, string> = {}) => new Map(Object.entries({
  ...TREE,
  [syncGitLeafSuite]: "",
  ...Object.fromEntries(syncGitLeafEdges.map((edge) => [edge, "export {};\n"])),
  ...extra,
}));
const selectSyncGitLeaf = (changed: string, files = syncGitLeafFiles()) =>
  selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });

test("W1-T13796: the selector covers the recorded suite for every recorded edge", () => {
  for (const edge of syncGitLeafEdges) {
    const selection = selectSyncGitLeaf(edge);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(syncGitLeafSuite), `${edge} must select the suite in the floor`);
  }
  assert.ok(!selectSyncGitLeaf("src/a.ts").suites.includes(syncGitLeafSuite), "an unrelated change must not select it");
});

test("W1-T13796: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  for (const edge of syncGitLeafEdges) {
    const { failures } = shadowRecord(selectSyncGitLeaf(edge), [syncGitLeafSuite], { [syncGitLeafSuite]: "failed" });
    assert.deepEqual(failures, [{ file: syncGitLeafSuite, floor: "selected", narrow: "selected", retry: "failed" }], edge);
  }
});

test("W1-T13796: the selector still selects every suite it selected before the repair", () => {
  const importer = "test/run-task-importer.test.ts";
  // Assembled so the graph scanner does not read this fixture as this file's own import of run-task.
  const fixtureImport = ["import", JSON.stringify("../src/run-task.js")].join(" ");
  const files = syncGitLeafFiles({ [importer]: `${fixtureImport};\n` });
  const withoutRepair = new Map(files);
  withoutRepair.delete(syncGitLeafSuite); // the rule is inert without its suite: the pre-repair selection
  for (const edge of syncGitLeafEdges) {
    const before = selectSyncGitLeaf(edge, withoutRepair);
    const after = selectSyncGitLeaf(edge, files);
    const added = (suites: readonly string[]) => [...new Set([...suites, syncGitLeafSuite])].sort();
    assert.deepEqual(after.suites, added(before.suites), edge);
    assert.deepEqual(after.narrow, added(before.narrow ?? []), edge);
  }
  assert.ok(selectSyncGitLeaf("src/run-task.ts", files).suites.includes(importer));
});

const serveSuite = "test/serve.test.ts";
const serveInboxEdges = [
  "src/lib/inbox.ts",
  "test/a-decline-can-be-taken-back.test.ts",
  "test/a-drafted-absence-proof-is-refused-at-the-ratify-floor.test.ts",
  "test/a-drafted-task-is-linted-with-the-push-floors-repo-facts.test.ts",
  "test/a-drafted-task-raised-to-risk-high-declares-its-band.test.ts",
  "test/a-failed-approve-tears-down-only-the-worktree-it-added.test.ts",
  "test/a-joining-approve-cuts-its-own-worktree.test.ts",
  "test/a-placeholder-draft-never-reaches-a-ratify-pr.test.ts",
  "test/a-ratification-draft-is-refused-before-it-reaches-ci.test.ts",
  "test/a-ratification-draft-names-only-paths-the-tree-holds.test.ts",
  "test/a-ratified-follow-up-carries-its-own-words.test.ts",
  "test/a-retired-tasks-proposal-cannot-be-ratified.test.ts",
  "test/adoption-debt-becomes-a-proposal.test.ts",
  "test/an-inbox-draft-is-linted-with-the-plan-pr-preflights-options.test.ts",
  "test/an-inbox-gardener-retires-only-proven-terminal-asks.test.ts",
  "test/approvals-land-in-one-pull-request.test.ts",
  "test/approve-files-a-shard-not-the-monolith.test.ts",
  "test/board-review-proposal-lifecycle.test.ts",
  "test/console-read-routes-share-the-serve-plan.test.ts",
  "test/every-lane-locks-its-worktree-before-adding-it.test.ts",
  "test/github-transport.test.ts",
  "test/inbox-approve-mint.test.ts",
  "test/inbox-approve.test.ts",
  "test/inbox-deps-unobservable.test.ts",
  "test/inbox-registry-atomic.test.ts",
  "test/inbox.test.ts",
  "test/inbox/inbox-feedback-response-causal-link.test.ts",
  "test/legacy-board-review-proposals-can-retire.test.ts",
  "test/live-write-guard-command-sites.test.ts",
  "test/panel-graph.test.ts",
  "test/proof-debt-becomes-a-proposal.test.ts",
  "test/the-console-inbox-can-decline-a-proposal.test.ts",
  "test/the-draft-lint-refuses-a-directory-as-a-files-entry.test.ts",
  "test/the-inbox-is-classified-once-per-change.test.ts",
];

function serveInboxInput(): AffectedSuitesInput {
  const files = new Map([serveSuite, ...serveInboxEdges].map((path) => [
    path,
    readFileSync(join(REPO_ROOT, path), "utf8"),
  ]));
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T14379: the selector covers the recorded suite for every recorded edge", () => {
  const input = serveInboxInput();
  for (const edge of serveInboxEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.narrow?.includes(serveSuite), `${edge} must select ${serveSuite} in narrow`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], input);
  assert.ok(!unrelated.narrow?.includes(serveSuite));
});

test("W1-T14379: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = serveInboxInput();
  for (const edge of serveInboxEdges) {
    const selection = selectAffectedSuites([edge], input);
    const { failures } = shadowRecord(selection, [serveSuite], { [serveSuite]: "failed" });
    assert.deepEqual(failures, [{ file: serveSuite, floor: "selected", narrow: "selected", retry: "failed" }], edge);
  }
});

test("W1-T14379: the selector still selects every suite it selected before the repair", () => {
  const input = serveInboxInput();
  // With the target absent, the repair is inactive while the other selection rules still run.
  const priorFiles = new Map(input.files);
  priorFiles.delete(serveSuite);
  const priorInput = { ...input, files: priorFiles };
  const withServe = (suites: readonly string[]) => [...new Set([...suites, serveSuite])].sort();
  for (const edge of serveInboxEdges) {
    const prior = selectAffectedSuites([edge], priorInput);
    const selection = selectAffectedSuites([edge], input);
    assert.equal(prior.fullRun, false, edge);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(prior.narrow, edge);
    assert.deepEqual(selection.suites, withServe(prior.suites), `${edge} must preserve its floor selection`);
    assert.deepEqual(selection.narrow, withServe(prior.narrow), `${edge} must preserve its narrow selection`);
  }
});

const daemonClosureSuite = "test/the-daemon-is-stale-only-when-its-own-closure-changed.test.ts";
const daemonClosureEdges = [
  "src/cli/commands/fix.ts",
  "src/lib/fix-round-rename-dodge.ts",
  "src/lib/gate-gardener.ts",
  "test/fix-lane/a-fix-round-that-renames-a-regex-matched-symbol-is-refused-before-push.test.ts",
];

function daemonClosureInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [daemonClosureSuite, ...daemonClosureEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T15319: the selector covers the recorded suite for every recorded edge", () => {
  const input = daemonClosureInput();
  for (const edge of daemonClosureEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(daemonClosureSuite), `${edge}: floor`);
    assert.ok(selection.narrow?.includes(daemonClosureSuite), `${edge}: narrow`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], input);
  assert.ok(!unrelated.narrow?.includes(daemonClosureSuite));
});

test("W1-T15319: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = daemonClosureInput();
  for (const edge of daemonClosureEdges) {
    const selection = selectAffectedSuites([edge], input);
    const { failures } = shadowRecord(selection, [daemonClosureSuite], { [daemonClosureSuite]: "failed" });
    assert.deepEqual(failures, [{
      file: daemonClosureSuite, floor: "selected", narrow: "selected", retry: "failed",
    }], edge);
  }
});

const crossProviderReviewSuite = "test/review/a-live-review-is-paired-with-a-shadow-review-on-the-other-provider.test.ts";
const crossProviderReviewEdges = [
  "src/lib/ledger-union.ts",
  "test/ledger/a-union-stream-answers-a-stored-rotation-unopened.test.ts",
];

const greenPullRequestReviewSuite = "test/review/a-green-pull-request-waiting-for-review-starts-before-a-new-worker.test.ts";
const greenPullRequestReviewEdges = [
  "src/lib/review-sticky-provider.ts",
  "src/lib/reviewer-model-incidents.ts",
  "src/lib/sweep.ts",
  "src/lib/worker-provider.ts",
  "src/lib/worker.ts",
  "test/review/a-diverged-reviewer-model-serves-no-code-pr-review.test.ts",
];

function greenPullRequestReviewInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [greenPullRequestReviewSuite, ...greenPullRequestReviewEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T16324: the selector covers the recorded suite for every recorded edge", () => {
  const input = greenPullRequestReviewInput();
  for (const edge of greenPullRequestReviewEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(greenPullRequestReviewSuite), `${edge}: floor`);
    assert.ok(selection.narrow?.includes(greenPullRequestReviewSuite), `${edge}: narrow`);
  }
});

test("W1-T16324: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = greenPullRequestReviewInput();
  for (const edge of greenPullRequestReviewEdges) {
    const selection = selectAffectedSuites([edge], input);
    const { failures } = shadowRecord(selection, [greenPullRequestReviewSuite], {
      [greenPullRequestReviewSuite]: "failed",
    });
    assert.deepEqual(failures, [{
      file: greenPullRequestReviewSuite, floor: "selected", narrow: "selected", retry: "failed",
    }], edge);
  }
});

test("W1-T16324: the selector still selects every suite it selected before the repair", () => {
  const input = greenPullRequestReviewInput();
  const priorFiles = new Map(input.files);
  priorFiles.delete(greenPullRequestReviewSuite);
  const priorInput = { ...input, files: priorFiles };
  const withTarget = (suites: readonly string[]) => [...new Set([...suites, greenPullRequestReviewSuite])].sort();
  for (const edge of greenPullRequestReviewEdges) {
    const prior = selectAffectedSuites([edge], priorInput);
    const after = selectAffectedSuites([edge], input);
    assert.equal(after.fullRun, false, edge);
    assert.ok(prior.narrow, edge);
    assert.deepEqual(after.suites, withTarget(prior.suites), `${edge}: floor preserved`);
    assert.deepEqual(after.narrow, withTarget(prior.narrow), `${edge}: narrow preserved`);
  }
});

function crossProviderReviewInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [crossProviderReviewSuite, ...crossProviderReviewEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T15719: the selector covers the recorded suite for every recorded edge", () => {
  const input = crossProviderReviewInput();
  for (const edge of crossProviderReviewEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(crossProviderReviewSuite), `${edge}: floor`);
    assert.ok(selection.narrow?.includes(crossProviderReviewSuite), `${edge}: narrow`);
  }
});

test("W1-T15719: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = crossProviderReviewInput();
  for (const edge of crossProviderReviewEdges) {
    const selection = selectAffectedSuites([edge], input);
    const { failures } = shadowRecord(selection, [crossProviderReviewSuite], { [crossProviderReviewSuite]: "failed" });
    assert.deepEqual(failures, [{
      file: crossProviderReviewSuite, floor: "selected", narrow: "selected", retry: "failed",
    }], edge);
  }
});

test("W1-T15719: the selector still selects every suite it selected before the repair", () => {
  const input = crossProviderReviewInput();
  const priorFiles = new Map(input.files);
  priorFiles.delete(crossProviderReviewSuite);
  const priorInput = { ...input, files: priorFiles };
  const withTarget = (suites: readonly string[]) => [...new Set([...suites, crossProviderReviewSuite])].sort();
  for (const edge of crossProviderReviewEdges) {
    const prior = selectAffectedSuites([edge], priorInput);
    const after = selectAffectedSuites([edge], input);
    assert.equal(after.fullRun, false, edge);
    assert.ok(prior.narrow, edge);
    assert.deepEqual(after.suites, withTarget(prior.suites), `${edge}: floor preserved`);
    assert.deepEqual(after.narrow, withTarget(prior.narrow), `${edge}: narrow preserved`);
  }
});

const mutationImporterMapSuite = "test/ci/gates/the-mutation-importer-map-sees-package-import-aliases.test.ts";
const mutationImporterMapEdges = [
  "scripts/write-only-ledger-step-baseline.json",
  "src/cli/commands/review.ts",
  "src/cli/commands/sweep.ts",
  "src/lib/ledger-steps.ts",
  "src/lib/review-shadow-pairs.ts",
  "src/lib/sweep.ts",
  "src/run-task.ts",
  "test/an-explicit-plan-lint-retry-request-drives-one-bounded-review.test.ts",
  "test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts",
] as const;

function mutationImporterMapInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [mutationImporterMapSuite, ...mutationImporterMapEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T15753: the selector covers the recorded suite for every recorded edge", () => {
  const input = mutationImporterMapInput();
  for (const edge of mutationImporterMapEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(mutationImporterMapSuite), `${edge}: floor`);
  }
});

test("W1-T15753: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = mutationImporterMapInput();
  for (const edge of mutationImporterMapEdges) {
    const selection = selectAffectedSuites([edge], input);
    const { failures } = shadowRecord(selection, [mutationImporterMapSuite], { [mutationImporterMapSuite]: "failed" });
    assert.deepEqual(failures, [{
      file: mutationImporterMapSuite, floor: "selected", narrow: "selected", retry: "failed",
    }], edge);
  }
});

test("W1-T15753: the selector still selects every suite it selected before the repair", () => {
  const input = mutationImporterMapInput();
  const priorFiles = new Map(input.files);
  priorFiles.delete(mutationImporterMapSuite);
  const priorInput = { ...input, files: priorFiles };
  const withRecordedSuite = (suites: readonly string[]) => [...new Set([...suites, mutationImporterMapSuite])].sort();
  for (const edge of mutationImporterMapEdges) {
    const prior = selectAffectedSuites([edge], priorInput);
    const after = selectAffectedSuites([edge], input);
    assert.equal(after.fullRun, false, edge);
    assert.deepEqual(after.suites, withRecordedSuite(prior.suites), `${edge}: floor preserved`);
    assert.ok(prior.narrow, edge);
    assert.deepEqual(after.narrow, withRecordedSuite(prior.narrow), `${edge}: narrow preserved`);
  }
});

test("W1-T15319: the selector still selects every suite it selected before the repair", () => {
  const input = daemonClosureInput();
  // Removing the target disables only its edge rule; all other selection arms still run.
  const priorFiles = new Map(input.files);
  priorFiles.delete(daemonClosureSuite);
  const withTarget = (suites: readonly string[]) => [...new Set([...suites, daemonClosureSuite])].sort();
  for (const edge of daemonClosureEdges) {
    const arms = { pathReaders: ["test/census.test.ts"], symbolSuites: ["test/b.test.ts"],
      recentFailures: ["test/unrelated.test.ts"] };
    const prior = selectAffectedSuites([edge], { ...input, ...arms, files: priorFiles });
    const after = selectAffectedSuites([edge], { ...input, ...arms });
    assert.equal(after.fullRun, false, edge);
    assert.ok(prior.narrow, edge);
    assert.ok(prior.narrow.includes("test/census.test.ts"));
    assert.ok(prior.narrow.includes("test/b.test.ts"));
    assert.ok(prior.narrow.includes("test/unrelated.test.ts"));
    assert.deepEqual(after.suites, withTarget(prior.suites), `${edge}: floor preserved`);
    assert.deepEqual(after.narrow, withTarget(prior.narrow), `${edge}: narrow preserved`);
  }
});

const opsGateMoverSuite = "test/plan/the-mover-leaves-out-a-record-the-ops-gate-would-refuse.test.ts";
const opsGateMoverEdges = [
  "src/lib/plan.ts",
  "test/plan/the-plan-loader-refuses-a-verify-that-is-not-auto-or-human.test.ts",
];

function opsGateMoverInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [opsGateMoverSuite, ...opsGateMoverEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T16288: the selector covers the recorded suite for every recorded edge", () => {
  const input = opsGateMoverInput();
  for (const edge of opsGateMoverEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.narrow?.includes(opsGateMoverSuite), `${edge}: narrow`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], input);
  assert.ok(unrelated.narrow);
  assert.ok(!unrelated.narrow.includes(opsGateMoverSuite));
});

test("W1-T16288: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = opsGateMoverInput();
  for (const edge of opsGateMoverEdges) {
    const selection = selectAffectedSuites([edge], input);
    const { failures } = shadowRecord(selection, [opsGateMoverSuite], { [opsGateMoverSuite]: "failed" });
    assert.deepEqual(failures, [{
      file: opsGateMoverSuite, floor: "selected", narrow: "selected", retry: "failed",
    }], edge);
  }
});

test("W1-T16288: the selector still selects every suite it selected before the repair", () => {
  const input = {
    ...opsGateMoverInput(),
    pathReaders: ["test/census.test.ts"],
    symbolSuites: ["test/b.test.ts"],
    recentFailures: ["test/unrelated.test.ts"],
  };
  // Without the target, its repair rule is inactive; every other selector arm still runs.
  const priorFiles = new Map(input.files);
  priorFiles.delete(opsGateMoverSuite);
  const withTarget = (suites: readonly string[]) => [...new Set([...suites, opsGateMoverSuite])].sort();
  for (const edge of [...opsGateMoverEdges, "src/a.ts"]) {
    const before = selectAffectedSuites([edge], { ...input, files: priorFiles });
    const after = selectAffectedSuites([edge], input);
    assert.equal(before.fullRun, false, edge);
    assert.equal(after.fullRun, false, edge);
    assert.ok(before.narrow, edge);
    for (const suite of [...input.pathReaders, ...input.symbolSuites, ...input.recentFailures]) {
      assert.ok(before.narrow.includes(suite), `${edge}: prior arm selects ${suite}`);
    }
    const expected = opsGateMoverEdges.includes(edge) ? withTarget : (suites: readonly string[]) => suites;
    assert.deepEqual(after.suites, expected(before.suites), `${edge}: floor preserved`);
    assert.deepEqual(after.narrow, expected(before.narrow), `${edge}: narrow preserved`);
  }
});

const healedTreeUnavailableSuite = "test/worker/run-task/scout-reviewer-healed-tree-unavailable.test.ts";
const reviewerHealthSource = "src/lib/reviewer-health.ts";
const reviewerHealthSuites = [
  "test/review/a-regression-blame-names-a-merge-that-matches-the-failure.test.ts",
  "test/review/a-reviewer-regression-heals-itself.test.ts",
];
const healedTreeUnavailableEdges = [reviewerHealthSource, ...reviewerHealthSuites];

function healedTreeUnavailableInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [healedTreeUnavailableSuite, ...healedTreeUnavailableEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T15375: the selector covers the recorded suite for every recorded edge", () => {
  const input = healedTreeUnavailableInput();
  for (const edge of healedTreeUnavailableEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.narrow?.includes(healedTreeUnavailableSuite), edge);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], input);
  assert.ok(unrelated.narrow);
  assert.ok(!unrelated.narrow.includes(healedTreeUnavailableSuite));
});

test("W1-T15375: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = healedTreeUnavailableInput();
  for (const edge of healedTreeUnavailableEdges) {
    const selection = selectAffectedSuites([edge], input);
    const { failures } = shadowRecord(selection, [healedTreeUnavailableSuite], { [healedTreeUnavailableSuite]: "failed" });
    assert.deepEqual(failures, [{
      file: healedTreeUnavailableSuite, floor: "selected", narrow: "selected", retry: "failed",
    }], edge);
  }
});

test("W1-T15375: the selector still selects every suite it selected before the repair", () => {
  const input = {
    ...healedTreeUnavailableInput(),
    pathReaders: ["test/census.test.ts"],
    symbolSuites: ["test/b.test.ts"],
    recentFailures: ["test/unrelated.test.ts"],
  };
  for (const edge of healedTreeUnavailableEdges) {
    const selection = selectAffectedSuites([edge], input);
    // Before the repair the floor reached all three reviewer-health suites from the source,
    // and both arms kept each changed review suite. The other three arms are exercised above.
    const floor = edge === reviewerHealthSource ? reviewerHealthSuites : [edge];
    const changedTests = edge === reviewerHealthSource ? [] : [edge];
    assert.deepEqual(selection.suites, [
      ...floor, ...input.pathReaders, ...input.recentFailures, healedTreeUnavailableSuite,
    ].sort(), `${edge}: floor preserves prior selections and includes the target`);
    assert.deepEqual(selection.narrow, [
      ...changedTests, ...input.pathReaders, ...input.symbolSuites, ...input.recentFailures, healedTreeUnavailableSuite,
    ].sort(), `${edge}: narrow preserves prior selections and includes the target`);
  }
});

const wallClockChildSuite = "test/no-daemon-loop-path-arms-a-wall-clock-child-timeout.test.ts";
const wallClockChildEdges = [
    "scripts/write-only-ledger-step-baseline.json",
    "src/cli/commands/fix.ts",
    "src/cli/commands/run-task-verb.ts",
    "src/run-task.ts",
    "test/a-commit-names-the-assignment-that-wrote-it.test.ts",
    "test/a-conflict-marker-never-reaches-a-commit.test.ts",
    "test/a-fix-commit-cannot-land-on-a-moved-branch.test.ts",
    "test/a-fix-round-may-add-its-own-registry-row.test.ts",
    "test/a-merge-conflict-round-merges-the-current-main.test.ts",
    "test/a-new-test-is-committed-through-the-subpath-alias.test.ts",
    "test/a-round-that-changed-nothing-is-not-a-missing-commit-line.test.ts",
    "test/a-worker-may-add-the-test-its-proof-names.test.ts",
    "test/a-writer-that-cannot-resume-still-names-its-commit.test.ts",
    "test/an-unresolved-conflict-outside-the-declared-paths-is-a-named-refusal.test.ts",
    "test/harness-commit-refusal-retry.test.ts",
    "test/retro-cash-divert.test.ts",
    "test/review-provider-provenance.test.ts",
    "test/the-harness-commits-for-a-worker-with-no-shell.test.ts",
    "test/worker/a-harness-commit-that-changes-a-doc-carries-a-fresh-docs-index.test.ts",
    "test/worker/run-task/a-fix-lane-commit-body-never-carries-an-over-long-line.test.ts",
];

function wallClockChildInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [wallClockChildSuite, ...wallClockChildEdges]) files.set(path, "export {};\n");
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T16730: the selector covers the recorded suite for every recorded edge", () => {
  const input = wallClockChildInput();
  for (const edge of wallClockChildEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(wallClockChildSuite), `${edge}: floor`);
    assert.ok(selection.narrow?.includes(wallClockChildSuite), `${edge}: narrow`);
  }
  const unrelated = selectAffectedSuites(["src/a.ts"], input);
  assert.ok(!unrelated.suites.includes(wallClockChildSuite));
});

test("W1-T16730: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = wallClockChildInput();
  for (const edge of wallClockChildEdges) {
    const selection = selectAffectedSuites([edge], input);
    const { failures } = shadowRecord(selection, [wallClockChildSuite], { [wallClockChildSuite]: "failed" });
    assert.deepEqual(failures, [{
      file: wallClockChildSuite, floor: "selected", narrow: "selected", retry: "failed",
    }], edge);
  }
});

test("W1-T16730: the selector still selects every suite it selected before the repair", () => {
  const input = {
    ...wallClockChildInput(),
    pathReaders: ["test/census.test.ts"],
    symbolSuites: ["test/b.test.ts"],
    recentFailures: ["test/unrelated.test.ts"],
  };
  // Without the target, its repair rule is inactive; every other selector arm still runs.
  const priorFiles = new Map(input.files);
  priorFiles.delete(wallClockChildSuite);
  const withTarget = (suites: readonly string[]) => [...new Set([...suites, wallClockChildSuite])].sort();
  for (const edge of [...wallClockChildEdges, "src/a.ts"]) {
    const before = selectAffectedSuites([edge], { ...input, files: priorFiles });
    const after = selectAffectedSuites([edge], input);
    assert.ok(before.narrow, edge);
    for (const suite of [...input.pathReaders, ...input.symbolSuites, ...input.recentFailures]) {
      assert.ok(before.narrow.includes(suite), `${edge}: prior arm selects ${suite}`);
    }
    const expected = wallClockChildEdges.includes(edge) ? withTarget : (suites: readonly string[]) => suites;
    assert.deepEqual(after.suites, expected(before.suites), `${edge}: floor preserved`);
    assert.deepEqual(after.narrow, expected(before.narrow), `${edge}: narrow preserved`);
  }
});

const spawnGuardSuite = "test/spawn-guard.test.ts";
const spawnGuardEdges = [
  "docs/cli-reference.md",
  "src/lib/fix-lineage-replay.ts",
  "src/run-task.ts",
  "test/fix-lane/a-failed-review-fix-replays-in-sealed-lineage-arms.test.ts",
];

function spawnGuardInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [spawnGuardSuite, ...spawnGuardEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T16753: the selector covers the recorded suite for every recorded edge", () => {
  const input = spawnGuardInput();
  for (const edge of spawnGuardEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(spawnGuardSuite), `${edge}: floor`);
    assert.ok(selection.narrow?.includes(spawnGuardSuite), `${edge}: narrow`);
  }
  assert.ok(!selectAffectedSuites(["src/a.ts"], input).suites.includes(spawnGuardSuite));
});

test("W1-T16753: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = spawnGuardInput();
  for (const edge of spawnGuardEdges) {
    const selection = selectAffectedSuites([edge], input);
    const { failures } = shadowRecord(selection, [spawnGuardSuite], { [spawnGuardSuite]: "failed" });
    assert.deepEqual(failures, [{ file: spawnGuardSuite, floor: "selected", narrow: "selected", retry: "failed" }], edge);
  }
});

test("W1-T16753: the selector still selects every suite it selected before the repair", () => {
  const input = {
    ...spawnGuardInput(),
    pathReaders: ["test/census.test.ts"],
    symbolSuites: ["test/b.test.ts"],
    recentFailures: ["test/unrelated.test.ts"],
  };
  const priorFiles = new Map(input.files);
  priorFiles.delete(spawnGuardSuite);
  for (const edge of [...spawnGuardEdges, "src/a.ts"]) {
    const before = selectAffectedSuites([edge], { ...input, files: priorFiles });
    const after = selectAffectedSuites([edge], input);
    assert.equal(before.fullRun, false, edge);
    assert.equal(after.fullRun, false, edge);
    assert.ok(before.narrow, edge);
    assert.ok(before.suites.every((suite) => after.suites.includes(suite)), `${edge}: floor preserved`);
    assert.ok(before.narrow.every((suite) => after.narrow?.includes(suite)), `${edge}: narrow preserved`);
    assert.equal(after.suites.includes(spawnGuardSuite), spawnGuardEdges.includes(edge), `${edge}: target`);
  }
});

const fixArmsLearnSuite = "test/fix-lane/fix-arms-learn-by-kind-of-red-round-and-pr.test.ts";
const fixArmsLearnEdges = ["src/lib/affected-suites.ts", "test/the-affected-suite-selector-runs-in-shadow.test.ts"];

function fixArmsLearnInput(): AffectedSuitesInput {
  const files = new Map(Object.entries(TREE));
  for (const path of [fixArmsLearnSuite, ...fixArmsLearnEdges]) {
    files.set(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  }
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T16905: the selector covers the recorded suite for every recorded edge", () => {
  const input = fixArmsLearnInput();
  for (const edge of fixArmsLearnEdges) {
    const selection = selectAffectedSuites([edge], input);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(fixArmsLearnSuite), `${edge}: floor`);
    assert.ok(selection.narrow?.includes(fixArmsLearnSuite), `${edge}: narrow`);
  }
  assert.ok(!selectAffectedSuites(["src/a.ts"], input).suites.includes(fixArmsLearnSuite));
});

test("W1-T16905: the shadow record reads the recorded suite as selected for every recorded edge", () => {
  const input = fixArmsLearnInput();
  for (const edge of fixArmsLearnEdges) {
    const selection = selectAffectedSuites([edge], input);
    const { failures } = shadowRecord(selection, [fixArmsLearnSuite], { [fixArmsLearnSuite]: "failed" });
    assert.deepEqual(failures, [{ file: fixArmsLearnSuite, floor: "selected", narrow: "selected", retry: "failed" }], edge);
  }
});

test("W1-T16905: the selector still selects every suite it selected before the repair", () => {
  const input = {
    ...fixArmsLearnInput(),
    pathReaders: ["test/census.test.ts"],
    symbolSuites: ["test/b.test.ts"],
    recentFailures: ["test/unrelated.test.ts"],
  };
  // Without the target, its repair rule is inactive; every other selector arm still runs.
  const priorFiles = new Map(input.files);
  priorFiles.delete(fixArmsLearnSuite);
  for (const edge of [...fixArmsLearnEdges, "src/a.ts"]) {
    const before = selectAffectedSuites([edge], { ...input, files: priorFiles });
    const after = selectAffectedSuites([edge], input);
    assert.equal(before.fullRun, false, edge);
    assert.equal(after.fullRun, false, edge);
    assert.ok(before.narrow, edge);
    assert.ok(before.suites.every((suite) => after.suites.includes(suite)), `${edge}: floor preserved`);
    assert.ok(before.narrow.every((suite) => after.narrow?.includes(suite)), `${edge}: narrow preserved`);
    assert.equal(after.suites.includes(fixArmsLearnSuite), fixArmsLearnEdges.includes(edge), `${edge}: target`);
  }
});
