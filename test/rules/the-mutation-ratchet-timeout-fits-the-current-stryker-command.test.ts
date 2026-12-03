// @census-reads: .github/workflows/ci.yml .github/workflows/ci-gate.yml stryker.conf.json src/lib/classify.ts test/helpers/repo-root.ts test/rules/the-mutation-ratchet-timeout-fits-the-current-stryker-command.test.ts — the two workflows, the Stryker config, the mutated module, the root helper, itself.
/**
 * W1-T15950 — mutation-ratchet's 32-minute ceiling (W1-T10217, #13422) was sized from cold runs of an
 * older Stryker command. #14217 and #14522 then added two test files to stryker.conf.json's
 * commandRunner, so every mutant runs more tests. The first cold run after that (#21617, head
 * 5fcbdd247) was cancelled at the ceiling twice, at 313 and then 338 of 363 mutants. A cancelled run
 * saves no incremental cache, so each re-run started cold and was cancelled again.
 *
 * REMEDY: a light-band job may not outgrow the 35m Playwright band (test/workflow-job-timeouts.test.ts),
 * so the run is split rather than given a longer ceiling. mutation-ratchet-shard mutates lines 1-327 of
 * classify.ts in parallel and uploads its report; mutation-ratchet mutates the rest, merges that report and
 * fails closed unless the shard succeeded and the merged count is the whole file's. Each half is sized by
 * W1-T10217's method (projected cold job x one head's measured pace spread) at the current command. The
 * shard keeps 32m; mutation-ratchet also keeps main's 41m whole-file floor (test/gardeners/
 * ci-friction-remedy-c4185795841ed38b.test.ts), which also covers its wait for the shard. The ratchet,
 * its baseline, its mutant set and its command are untouched.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";

import { repoRoot } from "#test/helpers/repo-root.js";

/** One measured cold Stryker run of the mutation-ratchet job (GitHub Actions job id), read from its log:
 *  `preSeconds` job start -> "Initial test run succeeded"; `mutationSeconds` from there to the last
 *  "Mutation testing" progress line; `tested`/`total` from that line. */
interface ColdRun {
  readonly job: number;
  readonly head: string;
  readonly preSeconds: number;
  readonly mutationSeconds: number;
  readonly tested: number;
  readonly total: number;
}

/** Both runs are of #21617's head at the current command (10 test files, 363 mutants of src/lib/classify.ts),
 *  and both were cancelled at 32 minutes. */
const COLD_RUNS: readonly ColdRun[] = [
  { job: 144243565327, head: "5fcbdd247", preSeconds: 61.5, mutationSeconds: 1870.3, tested: 313, total: 363 },
  { job: 144281594294, head: "5fcbdd247", preSeconds: 75.7, mutationSeconds: 1850.2, tested: 338, total: 363 },
];

/** W1-T10217's measured runner-to-runner pace spread on one head. It is wider than this head's own
 *  spread (1.09x), so the wider one sizes each half. */
const W1_T10217_PACE_SPREAD = 1.38;

/** The split, as `npx stryker run --mutate <range> --dryRunOnly` counted it on 12-03: 186 mutants in
 *  lines 1-327 and 177 after, 363 in all, the same 363 the cold runs above instrumented. */
const SPLIT_LINE = 327;
const HALF_MUTANTS = [186, 177] as const;

const STRYKER_TEST_FILES_AT_MEASUREMENT = 10;
const MUTATED = "src/lib/classify.ts";

type Step = { name?: string; run?: string; uses?: string; if?: string; with?: Record<string, unknown> };
type Job = { name?: string; "timeout-minutes"?: number; if?: string; steps?: Step[] };

function ciJobs(): Record<string, Job> {
  return (parseYaml(readFileSync(join(repoRoot(), ".github", "workflows", "ci.yml"), "utf8")) as { jobs: Record<string, Job> }).jobs;
}

function job(id: string): Job {
  const found = ciJobs()[id];
  assert.ok(found, `ci.yml must declare the ${id} job`);
  return found;
}

function strykerConf(): { mutate: string[]; commandRunner: { command: string } } {
  return JSON.parse(readFileSync(join(repoRoot(), "stryker.conf.json"), "utf8"));
}

function waitCapSeconds(): number {
  const gate = parseYaml(readFileSync(join(repoRoot(), ".github", "workflows", "ci-gate.yml"), "utf8")) as {
    jobs: Record<string, { env?: Record<string, string> }>;
  };
  return Number(gate.jobs["ci-gate"]?.env?.WAIT_CAP_SECONDS);
}

function ceilingSeconds(id: string): number {
  const minutes = job(id)["timeout-minutes"];
  assert.equal(typeof minutes, "number", `${id} must bound its own runtime`);
  return minutes! * 60;
}

/** The `--mutate` range each job's Stryker step passes, as [first, last] lines. */
function strykerRange(id: string): [number, number] {
  const runs = (job(id).steps ?? []).map((s) => s.run ?? "").filter((r) => /\bnpx stryker run\b/.test(r) && !/--dryRunOnly/.test(r));
  assert.equal(runs.length, 1, `${id} runs Stryker exactly once`);
  const m = new RegExp(`--mutate '${MUTATED.replace(/\./g, "\\.")}:(\\d+)-(\\d+)'`).exec(runs[0]!);
  assert.ok(m, `${id}'s Stryker step mutates a line range of ${MUTATED}`);
  return [Number(m[1]), Number(m[2])];
}

const paceSeconds = (r: ColdRun): number => r.mutationSeconds / r.tested;

/** The seconds a cold job needs for `mutants` mutants at that run's own measured pace. */
const projectedSeconds = (r: ColdRun, mutants: number): number => r.preSeconds + paceSeconds(r) * mutants;

function sameHeadPaceSpread(runs: readonly ColdRun[]): number {
  let spread = 1;
  for (const head of new Set(runs.map((r) => r.head))) {
    const paces = runs.filter((r) => r.head === head).map(paceSeconds);
    if (paces.length > 1) spread = Math.max(spread, Math.max(...paces) / Math.min(...paces));
  }
  return spread;
}

const spread = (): number => Math.max(W1_T10217_PACE_SPREAD, sameHeadPaceSpread(COLD_RUNS));

test("W1-T15950 criterion 1: the mutation-ratchet ceiling fits a cold run of the current Stryker command", () => {
  // The measurements must describe the command that runs today, or they size nothing.
  const files = strykerConf().commandRunner.command.split(/\s+/).filter((w) => w.endsWith(".test.ts"));
  assert.equal(files.length, STRYKER_TEST_FILES_AT_MEASUREMENT, "Stryker's command changed since these cold runs were measured: re-measure them");
  assert.ok(COLD_RUNS.length >= 2 && COLD_RUNS.every((r) => r.tested < r.total), "the bound needs measured cold runs, cancelled ones included");
  assert.equal(HALF_MUTANTS[0] + HALF_MUTANTS[1], COLD_RUNS[0]!.total, "the two halves hold every mutant the cold runs instrumented");
  const halves: Array<[string, number]> = [["mutation-ratchet-shard", HALF_MUTANTS[0]], ["mutation-ratchet", HALF_MUTANTS[1]]];
  for (const [id, mutants] of halves) {
    const need = Math.max(...COLD_RUNS.map((r) => projectedSeconds(r, mutants))) * spread();
    assert.ok(ceilingSeconds(id) >= need, `${id}'s ${ceilingSeconds(id) / 60}m ceiling cancels a cold run of its ${mutants} mutants: it needs ${(need / 60).toFixed(1)}m`);
  }
});

test("W1-T15950 criterion 2: a cold run touching classify.ts completes inside the ceiling", () => {
  assert.deepEqual(strykerConf().mutate, [MUTATED], "classify.ts is the mutated module these runs measured");
  // The whole file in one job is what the ceiling cut off; that is why it is split.
  for (const r of COLD_RUNS) assert.ok(projectedSeconds(r, r.total) > 32 * 60, `job ${r.job} was cut off by the 32-minute ceiling`);
  // Both halves run on every PR, and their ranges are contiguous from line 1 past the end of the file.
  for (const id of ["mutation-ratchet-shard", "mutation-ratchet"]) assert.equal(job(id).if, "github.event_name == 'pull_request'");
  const [aStart, aEnd] = strykerRange("mutation-ratchet-shard");
  const [bStart, bEnd] = strykerRange("mutation-ratchet");
  const source = readFileSync(join(repoRoot(), MUTATED), "utf8");
  assert.equal(aStart, 1);
  assert.equal(aEnd, SPLIT_LINE);
  assert.equal(bStart, SPLIT_LINE + 1);
  assert.ok(bEnd >= source.split("\n").length, "the second half reaches past the file's last line");
  // Stryker keeps only mutants a range wholly contains, so the split line must close a top-level declaration:
  // in this formatted file that is a column-0 "}" followed by a blank line, and no mutant spans it. The merge
  // step's whole-file count is the runtime check that no mutant was lost.
  const lines = source.split("\n");
  assert.ok(
    lines[SPLIT_LINE - 1] === "}" && lines[SPLIT_LINE]?.trim() === "",
    `line ${SPLIT_LINE} of ${MUTATED} must close a top-level declaration; move the split to one that does`,
  );
  // And the merge fails closed when the two halves do not add up to the whole file.
  const merge = (job("mutation-ratchet").steps ?? []).find((s) => s.name?.startsWith("Merge the two halves"));
  assert.match(merge?.run ?? "", /npx stryker run --dryRunOnly/, "the merge counts the whole file with Stryker itself");
  assert.match(merge?.run ?? "", /merged !== total/, "the merge refuses a short count");
});

test("W1-T15950 the mutation gate still runs Stryker below the ci-gate wait cap", () => {
  const ratchet = job("mutation-ratchet");
  assert.ok(
    ratchet.steps?.some((s) => /scripts\/mutation-ratchet\.mjs --report reports\/mutation\/mutation\.json --baseline scripts\/mutation-baseline\.json/.test(s.run ?? "")),
    "the job still compares the merged report against the same baseline",
  );
  const shard = job("mutation-ratchet-shard");
  assert.equal(shard.name, "mutation-ratchet-shard", "the wait step finds the shard by this exact name");
  const wait = (ratchet.steps ?? []).find((s) => s.name?.startsWith("Wait for the first half's shard"));
  assert.match(wait?.run ?? "", /"completed success"\) break/, "only a successful shard lets the ratchet go on");
  assert.match(wait?.run ?? "", /completed\*\) .*exit 1/, "any other ending fails the ratchet closed");
  const upload = (shard.steps ?? []).find((s) => s.uses?.startsWith("actions/upload-artifact@"));
  const download = (ratchet.steps ?? []).find((s) => s.uses?.startsWith("actions/download-artifact@"));
  assert.equal(upload?.with?.name, download?.with?.name, "the ratchet downloads the report the shard uploads");
  const cap = waitCapSeconds();
  for (const id of ["mutation-ratchet-shard", "mutation-ratchet"]) {
    assert.ok(Number.isFinite(cap) && ceilingSeconds(id) < cap, `${id} (${ceilingSeconds(id)}s) must stay below ci-gate's WAIT_CAP_SECONDS (${cap}s)`);
  }
});
