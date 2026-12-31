import assert from "node:assert/strict";
import { test } from "node:test";
import { collectCiFailureCorpus, type CorpusPr } from "#src/lib/ci-failure-corpus.js";
import { judgeCiLessonEfficacy } from "#src/lib/ci-lesson-recurrence.js";
import { mintCiLearningShards } from "#src/lib/measurement-cadence.js";

const run = (name: string, conclusion: string) => ({ name, status: "COMPLETED", conclusion, startedAt: "2026-12-28T10:00:00Z" });
const SHARD = "ci-shard (2/8)";
/** A pull request whose shard failed and was repaired; ci and ci-gate went red and green with it. */
const shardFailure = (number: number): CorpusPr => ({ number, commits: [
  { sha: `red${number}`, rollup: [run(SHARD, "FAILURE"), run("ci", "FAILURE"), run("ci-gate", "FAILURE")] },
  { sha: `green${number}`, rollup: [run(SHARD, "SUCCESS"), run("ci", "SUCCESS"), run("ci-gate", "SUCCESS")], changedFiles: ["src/a.ts"] },
] });
/** A pull request whose ci check failed with no failed shard to explain it. */
const ciAlone = (number: number): CorpusPr => ({ number, commits: [
  { sha: `red${number}`, rollup: [run(SHARD, "SUCCESS"), run("ci", "FAILURE")] },
  { sha: `green${number}`, rollup: [run(SHARD, "SUCCESS"), run("ci", "SUCCESS")], changedFiles: ["src/b.ts"] },
] });
const lesson = { findingId: "ci-learning:5:ci", gate: "ci", watermarkPr: 5 };
const drafted = (prs: CorpusPr[], filed: Array<typeof lesson> = []) =>
  mintCiLearningShards(collectCiFailureCorpus({ prs }), filed.map((f) => f.findingId), undefined, filed, { prs }).drafts.map((d) => [d.gate, d.prs]);

test("neither a failing shard nor the checks that collect it teach a lesson", () => {
  assert.deepEqual(drafted([shardFailure(7), shardFailure(9)]), []);
  assert.deepEqual(drafted([ciAlone(8)]), [["ci", [8]]], "red alone, it is the only evidence there is");
});

test("a lesson about a collecting check is not reopened by a failing shard", () => {
  assert.deepEqual(drafted([shardFailure(7), shardFailure(9)], [lesson]), []);
  assert.deepEqual(drafted([shardFailure(7), ciAlone(8)], [lesson]).find(([gate]) => gate === "ci"), ["ci", [8]], "its own failure still reopens it");
});

test("a failing shard says nothing for or against the lesson of the check that collects it", () => {
  const judge = (...prs: CorpusPr[]) => judgeCiLessonEfficacy(collectCiFailureCorpus({ prs }), [lesson]).map((l) => [l.verdict, l.laterPrs]);
  assert.deepEqual(judge(shardFailure(7)), [["unmeasurable", []]]);
  assert.deepEqual(judge(shardFailure(7), ciAlone(8)), [["recurred", [8]]]);
});

test("the corpus still holds every red check, so a gate's fire rate is unchanged", () => {
  const { pairs } = collectCiFailureCorpus({ prs: [shardFailure(7)] });
  assert.deepEqual(pairs.map((p) => [p.gate, p.collected === true]), [[SHARD, false], ["ci", true], ["ci-gate", true]]);
});

test("a check that stays red after its shard is repaired is a failure of its own", () => {
  const prs: CorpusPr[] = [{ number: 7, commits: [
    { sha: "a", rollup: [run(SHARD, "FAILURE"), run("ci", "FAILURE")] },
    { sha: "b", rollup: [run(SHARD, "SUCCESS"), run("ci", "FAILURE")] },
    { sha: "c", rollup: [run(SHARD, "SUCCESS"), run("ci", "SUCCESS")], changedFiles: ["src/b.ts"] },
  ] }];
  assert.deepEqual(drafted(prs).map(([gate]) => gate), ["ci"]);
});

test("a failed review does not explain a red ci-gate", () => {
  const rollup = [run("ci-gate", "FAILURE"), { context: "remudero-review", state: "FAILURE", startedAt: "2026-12-28T10:00:00Z" }];
  assert.equal(collectCiFailureCorpus({ prs: [{ number: 7, commits: [{ sha: "a", rollup }] }] }).pairs.find((p) => p.gate === "ci-gate")?.collected, undefined);
});

test("a lesson already filed about a shard is neither reopened nor handed on", () => {
  const prs = [shardFailure(7), shardFailure(9)];
  for (const mark of ["", "#r1", "#r2"]) {
    const filed = [{ findingId: `ci-learning:5${mark}:${SHARD}`, gate: SHARD, watermarkPr: 5 }];
    const { drafts, excludedFindings, ladder } = mintCiLearningShards(collectCiFailureCorpus({ prs }), [filed[0].findingId], undefined, filed, { prs });
    assert.deepEqual({ drafts, excludedFindings, ladder }, { drafts: [], excludedFindings: [], ladder: [] }, mark);
  }
});

test("a check that names a cause keeps its place when many shards fail", () => {
  const shards = (number: number): CorpusPr => ({ number, commits: ["FAILURE", "SUCCESS"].map((conclusion) => ({
    sha: `${conclusion}${number}`, changedFiles: ["src/a.ts"], rollup: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => run(`ci-shard (${n}/8)`, conclusion)),
  })) });
  const lint: CorpusPr = { number: 9, commits: [
    { sha: "red9", rollup: [run("CodeQL (javascript/typescript)", "FAILURE")] },
    { sha: "green9", rollup: [run("CodeQL (javascript/typescript)", "SUCCESS")], changedFiles: ["src/b.ts"] },
  ] };
  assert.deepEqual(drafted([shards(7), shards(8), lint]), [["CodeQL (javascript/typescript)", [9]]]);
});
