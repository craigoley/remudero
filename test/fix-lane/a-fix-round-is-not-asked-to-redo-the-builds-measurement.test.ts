import assert from "node:assert/strict";
import { test } from "node:test";
import { anchoredFixOutcome } from "#src/lib/fix-outcome.js";
import {
  BUILD_MEASUREMENT_ANSWERED_LINE, BUILD_MEASUREMENT_RE, deriveFixMode, renderFixPrompt, type FixEvidence,
} from "#src/lib/prompt-render.js";
import { REFUSAL_REASON_CLASSES } from "#src/lib/review.js";

// W1-T14113: the fix prompt carries the whole task design, pre-build steps included. A fix worker cannot
// reach the host ledger those steps read, so it is told that the build round already ran them.

const branch = "run-W1-T9-1795000000000";
const DESIGN_HEADER = "AUTHORITATIVE TASK DESIGN:";
const PLAIN_DESIGN = "1. Measure the fixture twice.\n2. The run must stop, then report its count.";
const AMENDMENT = "FIXTURE AMENDMENT TEXT";

const MATCHING: ReadonlyArray<{ label: string; design: string }> = [
  { label: "a MEASURE FIRST step", design: "MEASURE FIRST, read-only: count the fixture rows.\n1. Change the parser." },
  { label: "only a STOP clause", design: "1. Change the parser. If the fixture has no rows, STOP and report." },
  { label: "both, in other letter case", design: "Measure first: count the rows. If none, stop and report it." },
  { label: "phrases wrapped over two lines", design: "0. MEASURE\n   FIRST: count the rows. If none, STOP\nand report." },
];
const NOT_MATCHING: ReadonlyArray<string> = [
  PLAIN_DESIGN,
  "A STOP file, a PAUSE file and a restart request still win.",
  "MEASURE AFTER: report the pass rate in the PR body.",
  "The first measure is the row count.",
];

/** Every fix mode, with the mode its evidence must derive (the control). */
const ROUNDS: ReadonlyArray<{ mode: string; evidence: FixEvidence }> = [
  { mode: "ci-log", evidence: { ciFailures: [{ name: "unit", logTail: "not ok 1 - boom" }] } },
  {
    mode: "merge-conflict",
    evidence: { mergeConflict: { files: [{ path: "src/lib/fixture.ts", oursDeleted: 1, theirsDeleted: 1 }], oursLog: "ours", theirsLog: "theirs" } },
  },
  { mode: "plan-gate", evidence: { planGateFindings: [{ check: "plan-lint", firstLine: "bad key" }] } },
  { mode: "gate-fix", evidence: { actionableGateFailures: [{ reason: "add the missing trailer" }] } },
  {
    mode: "proof-discrimination",
    evidence: { proofDiscrimination: { proofs: [{ claim: "c", proof: "grep: x in y", proofExec: "not_executable" }] } },
  },
  {
    mode: "reviewer-unmet",
    evidence: {
      review: {
        unmetCriteria: [{ claim: "c", proof: "grep: x in y", met: false, reason: "the row still parses", proof_exec: "executed_fail", criterionIndex: 1 }],
        summary: "one visible gap",
      },
    },
  },
];

type FixtureTask = Parameters<typeof renderFixPrompt>[0]["task"];
/** The external-data envelope draws a fresh boundary per render, so it is held constant to compare renders. */
const render = (evidence: FixEvidence, task: Partial<FixtureTask>, harnessCommits = false): string =>
  renderFixPrompt({ task: { id: "W1-T9", title: "fixture task", files: ["src/lib/fixture.ts"], ...task }, round: 2, branch, evidence, harnessCommits })
    .replace(/boundary="[^"]+"/g, 'boundary="fixture"');
const countOf = (text: string, needle: string): number => text.split(needle).length - 1;

test("W1-T14113 criterion 1: a design with a MEASURE FIRST step or a STOP clause is followed by the answered line in every mode", () => {
  for (const { mode, evidence } of ROUNDS) {
    assert.equal(deriveFixMode(evidence), mode, `control: the fixture derives ${mode}`);
    for (const { label, design } of MATCHING) {
      for (const harnessCommits of [false, true]) {
        const prompt = render(evidence, { design, amendment: AMENDMENT }, harnessCommits);
        assert.ok(
          prompt.includes(`\n\n${DESIGN_HEADER}\n${design}\n${BUILD_MEASUREMENT_ANSWERED_LINE}\n\nAUTHORITATIVE TASK AMENDMENT:\n${AMENDMENT}\n`),
          `${mode}, ${label}: the line sits directly after the design and before the amendment`,
        );
        assert.equal(countOf(prompt, BUILD_MEASUREMENT_ANSWERED_LINE), 1, `${mode}, ${label}: rendered once`);
      }
    }
  }
});

test("W1-T14113 criterion 1: the line names the build round's result, this round's work and what is not a blocker", () => {
  const line = BUILD_MEASUREMENT_ANSWERED_LINE;
  assert.ok(!line.includes("\n"), "one physical line");
  assert.match(line, /MEASURE FIRST step and any STOP and report clause were the build round's: it ran them .* result is kept on the host for the safety judges, never in the PR body\./);
  assert.match(line, /This round answers the review findings and CI reds of this head\./);
  assert.match(line, /A host ledger, history window or measurement you cannot reach is not a NEEDS_DESIGN blocker\./);
});

test("W1-T14113 criterion 1: the line keeps a real stop condition reportable", () => {
  const line = BUILD_MEASUREMENT_ANSWERED_LINE;
  assert.match(line, /If a finding or red truly needs a new measurement, or shows that a STOP condition is met, NEEDS_DESIGN may name that finding or red\./);
  assert.match(line, /A limit the design sets on an edit still binds yours\./);
  assert.equal(anchoredFixOutcome(line), undefined, "the line is not itself an outcome report");
});

test("W1-T14113 criterion 2: the design pattern accepts both phrases and refuses near misses", () => {
  for (const { label, design } of MATCHING) assert.equal(BUILD_MEASUREMENT_RE.test(design), true, label);
  for (const design of NOT_MATCHING) assert.equal(BUILD_MEASUREMENT_RE.test(design), false, design);
});

test("W1-T14113 criterion 2: a design with neither phrase renders the prompt without the line, and nothing else differs", () => {
  for (const { mode, evidence } of ROUNDS) {
    for (const harnessCommits of [false, true]) {
      for (const design of NOT_MATCHING) {
        const plain = render(evidence, { design, amendment: AMENDMENT }, harnessCommits);
        assert.ok(plain.includes(`\n\n${DESIGN_HEADER}\n${design}\n\nAUTHORITATIVE TASK AMENDMENT:\n${AMENDMENT}\n`), `${mode}: design and amendment stay adjacent`);
        assert.ok(!plain.includes(BUILD_MEASUREMENT_ANSWERED_LINE), `${mode}: no line for: ${design}`);
        for (const matching of MATCHING) {
          const withLine = render(evidence, { design: matching.design, amendment: AMENDMENT }, harnessCommits);
          assert.equal(withLine.replace(`${matching.design}\n${BUILD_MEASUREMENT_ANSWERED_LINE}\n`, `${design}\n`), plain, `${mode}: the line is the only addition`);
        }
      }
    }
  }
});

test("W1-T14113 criterion 2: a task with no readable design gets no line, whatever its amendment or title says", () => {
  const evidence = ROUNDS[0]!.evidence;
  for (const task of [
    {},
    { design: "" },
    { amendment: "MEASURE FIRST, then STOP and report." },
    { title: "MEASURE FIRST", design: PLAIN_DESIGN },
    { design: MATCHING[0]!.design, narrativeUnavailable: true as const },
  ]) {
    assert.ok(!render(evidence, task).includes(BUILD_MEASUREMENT_ANSWERED_LINE), JSON.stringify(task));
  }
});

test("W1-T14113 criterion 2: the FIX_OUTCOME lines, NEEDS_DESIGN and the REFUSED grammar are unchanged beside the line", () => {
  for (const { mode, evidence } of ROUNDS) {
    const prompt = render(evidence, { design: MATCHING[0]!.design });
    if (mode === "plan-gate") {
      assert.ok(!prompt.includes("\nFIX_OUTCOME: "), "the plan-gate round never carried the outcome footer");
      assert.ok(prompt.includes("Edit only these exact paths."), "the plan-gate body still renders");
      continue;
    }
    const lines = prompt.split("\n");
    assert.deepEqual(lines.filter((line) => line.startsWith("FIX_OUTCOME: ")).map((line) => line.split(" ")[1]), ["FIXED", "BASE_RED", "FLAKE", "NEEDS_SCOPE", "NEEDS_DESIGN"]);
    const at = lines.indexOf("FIX_OUTCOME: NEEDS_DESIGN <reason> — name the design blocker in at most 500 characters; no second round runs on this head.");
    assert.ok(at > 0, `${mode}: the NEEDS_DESIGN line is unchanged`);
    assert.deepEqual(lines.slice(at + 1, at + 4), [
      "If the blocker is that an acceptance criterion cannot be met as written, put this block above the FIX_OUTCOME line, one line per criterion:",
      "REFUSED:",
      `<criterion index>. [${REFUSAL_REASON_CLASSES.join("|")}] <one concrete sentence>`,
    ]);
  }
});
