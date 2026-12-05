// @census-reads: .github/workflows/ci.yml .github/workflows/ci-gate.yml stryker.conf.json src/lib/classify.ts scripts/mutation-split.mjs test/helpers/repo-root.ts test/helpers/gh-stub.ts test/rules/the-mutation-ratchet-timeout-fits-the-current-stryker-command.test.ts — the two workflows, the Stryker config, the mutated module, the split script, the root helper, itself.
/**
 * W1-T15950 — mutation-ratchet's 32-minute ceiling (W1-T10217, #13422) was sized from cold runs of an
 * older Stryker command. #14217 and #14522 then added two test files to stryker.conf.json's
 * commandRunner, so every mutant runs more tests. The first cold run after that (#21617, head
 * 5fcbdd247) was cancelled at the ceiling twice, at 313 and then 338 of 363 mutants. A cancelled run
 * saves no incremental cache, so each re-run started cold and was cancelled again.
 *
 * REMEDY: a light-band job may not outgrow the 35m Playwright band (test/workflow-job-timeouts.test.ts),
 * so the run is split rather than given a longer ceiling. mutation-ratchet-shard mutates the first half of
 * classify.ts in parallel and uploads its report; mutation-ratchet mutates the rest, merges that report and
 * fails closed unless the shard succeeded and the merged count is the whole file's. scripts/mutation-split.mjs
 * picks the split line from the file as it is, so an edit above the old line cannot strand a mutant. Each half is sized by
 * W1-T10217's method (projected cold job x one head's measured pace spread) at the current command. The
 * ratchet, its baseline, its mutant set and its command are untouched; both jobs keep 32m.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";

import { chooseSplit, mergeHalves, mutantSpans, mutatedFiles, parseSpec, planSplit } from "#scripts/mutation-split.mjs";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghStubPath, pathWith } from "#test/helpers/gh-stub.js";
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

/** MEASURED cold runs of the SPLIT jobs themselves, start to finish, on GitHub's runners (review of #21633 asked for
 *  these, not projections). Run 47233483960 at head 5f222abb1: no incremental cache for either half existed yet.
 *  `jobSeconds` is the job's own start to completion; `strykerDoneSeconds` is job start to Stryker's last line. That
 *  run's mutation-ratchet ended early on a 502 in its shard wait (fixed since), so its own half comes from run
 *  47241695731 at head a40051bc8, where mutation-ratchet had no incremental cache either and ran to success. */
interface SplitColdRun {
  readonly job: number;
  readonly id: "mutation-ratchet-shard" | "mutation-ratchet";
  readonly mutants: number;
  readonly strykerDoneSeconds: number;
  readonly jobSeconds?: number;
}
const SPLIT_COLD_RUNS: readonly SplitColdRun[] = [
  // 00:07:13 -> Stryker "Done in 17 minutes and 47 seconds" at 00:25:45 -> job completed 00:25:52.
  { job: 144706365871, id: "mutation-ratchet-shard", mutants: 186, strykerDoneSeconds: 1112, jobSeconds: 1119 },
  // 01:17:22 -> Stryker "Done in 12 minutes and 27 seconds" at 01:30:26 -> wait, download, merge, ratchet -> job completed 01:30:37.
  // (Run 47233483960's cold half of the same 177 mutants finished Stryker sooner, at 710s.)
  { job: 144735412980, id: "mutation-ratchet", mutants: 177, strykerDoneSeconds: 784, jobSeconds: 795 },
];

/** W1-T10217's measured runner-to-runner pace spread on one head. It is wider than this head's own
 *  spread (1.09x), so the wider one sizes each half. */
const W1_T10217_PACE_SPREAD = 1.38;

/** stryker.conf.json's commandRunner command when every cold run above was measured (unchanged since #14522, 10-26). */
const STRYKER_COMMAND_AT_MEASUREMENT =
  "node --test --import tsx --import ./test/setup/tmp-hygiene.ts test/classify.test.ts test/fix-rung-classify.test.ts " +
  "test/block-reason.test.ts test/three-retries-in-three-seconds-against-a-lockout.test.ts " +
  "test/session-limit-is-a-refusal-not-a-success.test.ts test/codex-quota-window-refusal.test.ts " +
  "test/a-capped-pr-exhausts-repair-before-it-reaches-a-human.test.ts test/cash-fallback-reads-the-remaining-allowance.test.ts " +
  "test/the-fix-progress-judge-sees-the-red-it-rules-on.test.ts test/inflight-contention-does-not-durably-block.test.ts";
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

/** The `--mutate` argument each job's Stryker step passes, and whether a split step feeds it. */
function strykerMutate(id: string): string {
  const steps = job(id).steps ?? [];
  const runs = steps.map((s) => s.run ?? "").filter((r) => /\bnpx stryker run\b/.test(r) && !/--dryRunOnly/.test(r));
  assert.equal(runs.length, 1, `${id} runs Stryker exactly once`);
  const m = /--mutate "([^"]+)"/.exec(runs[0]!);
  assert.ok(m, `${id}'s Stryker step passes a --mutate range`);
  assert.ok(
    steps.some((s) => (s as { id?: string }).id === "split" && /node scripts\/mutation-split\.mjs --config stryker\.conf\.json >> "\$GITHUB_OUTPUT"/.test(s.run ?? "")),
    `${id} computes its split from stryker.conf.json's mutated file with scripts/mutation-split.mjs`,
  );
  return m[1]!;
}

/** The two halves' mutant counts for `source`, as the split script chooses them. */
async function halves(source: string): Promise<{ line: number; first: number; second: number; total: number; spans: Array<[number, number]> }> {
  const spans = await mutantSpans(MUTATED, source);
  return { ...chooseSplit(spans, source.split("\n").length), spans };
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

test("W1-T15950 criterion 1: the mutation-ratchet ceiling fits a cold run of the current Stryker command", async () => {
  // The measurements must describe the command that runs today, or they size nothing.
  assert.equal(strykerConf().commandRunner.command, STRYKER_COMMAND_AT_MEASUREMENT, "Stryker's command changed since these cold runs were measured: re-measure them");
  assert.ok(COLD_RUNS.length >= 2 && COLD_RUNS.every((r) => r.tested < r.total), "the bound needs measured cold runs, cancelled ones included");
  // Each half holds the mutants the split script gives it from the file as it is today.
  const split = await halves(readFileSync(join(repoRoot(), MUTATED), "utf8"));
  assert.equal(split.first + split.second, split.total, "the two halves hold every mutant of the file");
  for (const [id, mutants] of [["mutation-ratchet-shard", split.first], ["mutation-ratchet", split.second]] as const) {
    const need = Math.max(...COLD_RUNS.map((r) => projectedSeconds(r, mutants))) * spread();
    assert.ok(ceilingSeconds(id) >= need, `${id}'s ${ceilingSeconds(id) / 60}m ceiling cancels a cold run of its ${mutants} mutants: it needs ${(need / 60).toFixed(1)}m`);
  }
  // And the measured cold runs of the split jobs fit, with the same spread. mutation-ratchet waits for the shard, so
  // its critical path is the slower of its own Stryker run and the shard's whole job, plus its merge and ratchet.
  const shard = SPLIT_COLD_RUNS.find((r) => r.id === "mutation-ratchet-shard")!;
  const ratchet = SPLIT_COLD_RUNS.find((r) => r.id === "mutation-ratchet")!;
  assert.equal(shard.mutants + ratchet.mutants, 363, "the measured halves together are the whole file the cold runs above measured");
  assert.ok(shard.jobSeconds! * spread() <= ceilingSeconds("mutation-ratchet-shard"),
    `the shard's measured ${(shard.jobSeconds! / 60).toFixed(1)}m cold job x${spread()} must fit its ceiling`);
  // After its own Stryker run, mutation-ratchet waits for the shard (one poll interval at worst once the shard is done, read from the step),
  // then downloads, merges and runs mutation-ratchet.mjs: the measured tail.
  const waitStep = (job("mutation-ratchet").steps ?? []).find((st) => st.name?.startsWith("Wait for the first half's shard"));
  const POLL_SECONDS = Number(/\bsleep (\d+)\b/.exec(waitStep?.run ?? "")?.[1]);
  assert.ok(POLL_SECONDS > 0, "the shard wait polls on a fixed sleep that this path is sized with");
  const tail = ratchet.jobSeconds! - ratchet.strykerDoneSeconds;
  const ratchetPath = (Math.max(ratchet.strykerDoneSeconds, shard.jobSeconds!) + POLL_SECONDS + tail) * spread();
  assert.ok(ratchetPath <= ceilingSeconds("mutation-ratchet"),
    `mutation-ratchet's measured cold path x${spread()} is ${(ratchetPath / 60).toFixed(1)}m, over its ceiling`);
});

test("W1-T15950 criterion 2: a cold run touching classify.ts completes inside the ceiling", async () => {
  assert.deepEqual(strykerConf().mutate, [MUTATED], "classify.ts is the mutated module these runs measured");
  // The whole file in one job is what the ceiling cut off; that is why it is split.
  for (const r of COLD_RUNS) assert.ok(projectedSeconds(r, r.total) > 32 * 60, `job ${r.job} was cut off by the 32-minute ceiling`);
  // Both halves run on every PR, each from the split the script computes on the tree it runs on.
  for (const id of ["mutation-ratchet-shard", "mutation-ratchet"]) assert.equal(job(id).if, "github.event_name == 'pull_request'");
  assert.equal(strykerMutate("mutation-ratchet-shard"), "${{ steps.split.outputs.first }}");
  assert.equal(strykerMutate("mutation-ratchet"), "${{ steps.split.outputs.second }}");
  // A PR that edits classify.ts still splits cleanly: insert a line at several places (the review of #21633
  // showed one added line above a fixed split stranding a mutant) and the split still loses none.
  const source = readFileSync(join(repoRoot(), MUTATED), "utf8");
  const lines = source.split("\n");
  for (const at of [0, Math.floor(lines.length / 3), Math.floor(lines.length / 2), lines.length - 1]) {
    const edited = [...lines.slice(0, at), "// an added line", ...lines.slice(at)].join("\n");
    const split = await halves(edited);
    assert.equal(split.first + split.second, split.spans.length, `an edit at line ${at + 1} keeps every mutant in one half`);
    assert.ok(split.spans.every(([start, end]) => end <= split.line || start > split.line), `no mutant spans line ${split.line}`);
    for (const mutants of [split.first, split.second]) {
      const need = Math.max(...COLD_RUNS.map((r) => projectedSeconds(r, mutants))) * spread();
      assert.ok(need <= 32 * 60, `after an edit at line ${at + 1}, a half of ${mutants} mutants needs ${(need / 60).toFixed(1)}m`);
    }
  }
  // And the merge fails closed when the two halves do not add up to the whole file.
  const merge = (job("mutation-ratchet").steps ?? []).find((s) => s.name?.startsWith("Merge the two halves"));
  assert.match(merge?.run ?? "", /TOTAL="\$\{\{ steps\.split\.outputs\.total \}\}"/, "the merge counts the whole file with Stryker's own instrumenter, not a second initial test run");
  assert.match(
    merge?.run ?? "",
    /node scripts\/mutation-split\.mjs --merge .*\n.*steps\.split\.outputs\.first.*steps\.split\.outputs\.second/,
    "the merge keeps each half's current range and refuses a count that is not the whole file's",
  );

  // A SECOND push that moves the split (review of #21633). Each half restores its own incremental cache, and Stryker
  // keeps cached results outside the current --mutate range, so the half whose range shrank still reports mutants
  // that now belong to the other half. A helper added near the top moves the split; the merge must drop the extras.
  const helper = ["export const splitProbe = (a: number, b: number): string => (a > 1 && b < 5 ? `x${a + b}` : \"y\");"];
  const before = await halves(source);
  const after = await halves([...helper, ...lines].join("\n"));
  assert.notEqual(after.line, before.line + helper.length, "the added helpers move the split, not only shift it by their own lines");
  const report = (spans: Array<[number, number]>) => ({
    files: { [MUTATED]: { mutants: spans.map(([start, end]) => ({ location: { start: { line: start }, end: { line: end } } })) } },
  });
  const firstRange: [number, number] = [1, after.line];
  const secondRange: [number, number] = [after.line + 1, 99999];
  const firstSpec = { [MUTATED]: firstRange };
  const secondSpec = { [MUTATED]: secondRange };
  // What each half reports on that push: every mutant its range EVER held, the old split's range included
  // (shifted by the added lines, as Stryker's incremental diff maps an unchanged mutant to its new place).
  const oldLine = before.line + helper.length;
  // Several mutants can share one line span, so a half's report is a set of mutant INDICES, not of spans.
  const inRange = (lo: number, hi: number) => after.spans.flatMap(([start, end], i) => (start >= lo && end <= hi ? [i] : []));
  const halfReport = (...ranges: Array<[number, number]>) =>
    report([...new Set(ranges.flatMap(([lo, hi]) => inRange(lo, hi)))].map((i) => after.spans[i]!));
  const shardReport = halfReport([1, oldLine], firstRange);
  const ratchetReport = halfReport([oldLine + 1, 99999], secondRange);
  const reported = shardReport.files[MUTATED].mutants.length + ratchetReport.files[MUTATED].mutants.length;
  assert.ok(reported > after.spans.length, `the cached halves over-report (${reported} for ${after.spans.length}): this is the case the review reproduced`);
  const { count } = mergeHalves(shardReport, ratchetReport, firstSpec, secondSpec, after.spans.length);
  assert.equal(count, after.spans.length, "the merge keeps exactly the whole file's mutants after the split moved");
  // And it still fails closed when a half is really missing mutants.
  assert.throws(
    () => mergeHalves(report([]), ratchetReport, firstSpec, secondSpec, after.spans.length),
    /merged \d+ mutants, but Stryker instruments \d+/,
  );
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
  // A re-run of failed jobs can carry a successful shard forward from an earlier attempt, and the latest-attempt list
  // is not relied on to show it (review of #21633), so the wait reads EVERY attempt's jobs and the shard's newest
  // execution decides.
  assert.match(wait?.run ?? "", /actions\/runs\/\$\{GITHUB_RUN_ID\}\/jobs\?filter=all/, "the wait reads every attempt's jobs");
  assert.doesNotMatch(wait?.run ?? "", /filter=latest|\/attempts\//, "the wait never reads only one attempt's jobs");
  // Run the real step with a stubbed gh and sleep: a failed read (the HTTP 502 that ended the first measured run of
  // this job on 12-04) polls again, a successful shard ends the wait, and any other ending fails closed.
  const runWait = (answers: string[]) => {
    const state = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}mutation-wait-`));
    const calls = join(state, "calls");
    const args = join(state, "args");
    writeFileSync(calls, "0");
    writeFileSync(args, "");
    const replies = answers
      .map((a, i) => (a === "502" ? `[ "$n" = ${i} ] && { echo "gh: Server Error (HTTP 502)" >&2; exit 1; }` : `[ "$n" = ${i} ] && { echo "${a}"; exit 0; }`))
      .join("\n");
    const bin = ghStubPath(`#!/usr/bin/env bash\nn=$(cat "${calls}"); echo $((n + 1)) > "${calls}"; echo "$2" >> "${args}"\n${replies}\nexit 1\n`);
    try {
      writeFileSync(join(bin, "sleep"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
      const res = spawnSync("bash", ["-e", "-c", wait!.run!], {
        encoding: "utf8",
        env: { ...process.env, PATH: pathWith(bin), GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "1" },
      });
      const pages = readFileSync(args, "utf8").trim().split("\n").map((a) => Number(/[?&]page=(\d+)/.exec(a)?.[1]));
      return { status: res.status, out: res.stdout + res.stderr, calls: Number(readFileSync(calls, "utf8")), pages };
    } finally {
      rmSync(state, { recursive: true, force: true });
      rmSync(dirname(bin), { recursive: true, force: true });
    }
  };
  // One page of the jobs list as the step's jq prints it: the page's job count, then each shard row
  // ("<run_attempt> <job id> <status> <conclusion>").
  const page = (rows: string[], count = rows.length) => [String(count), ...rows].join("\n");
  const retried = runWait(["502", page(["1 11 in_progress null"]), page(["1 11 completed success"])]);
  assert.equal(retried.status, 0, retried.out);
  assert.equal(retried.calls, 3, "a failed read and an unfinished shard both poll again");
  const failed = runWait(["502", page(["1 11 completed failure"])]);
  assert.equal(failed.status, 1, failed.out);
  assert.match(failed.out, /mutation-ratchet-shard ended 'failure'/);
  // The retry case the review replayed: attempt 2 re-ran other jobs, and only attempt 1 holds the successful shard.
  const carried = runWait([page(["1 11 completed success"], 7)]);
  assert.equal(carried.status, 0, carried.out);
  // When the shard itself ran again, its newest execution decides, whichever way the older one ended.
  const rerunFailed = runWait([page(["1 11 completed success", "2 40 in_progress null"]), page(["1 11 completed success", "2 40 completed failure"])]);
  assert.equal(rerunFailed.status, 1, rerunFailed.out);
  assert.match(rerunFailed.out, /mutation-ratchet-shard ended 'failure'/);
  const rerunPassed = runWait([page(["2 40 completed success", "1 11 completed failure"])]);
  assert.equal(rerunPassed.status, 0, rerunPassed.out);
  // GitHub answers 502 to a 100-job page of this workflow's runs, so the list is read in 10-job pages, all of them.
  assert.match(wait?.run ?? "", /per_page=10&page=\$\{page\}/, "the jobs list is read in small pages");
  assert.doesNotMatch(wait?.run ?? "", /per_page=100/, "a 100-job page is never asked for");
  const paged = runWait([page([], 10), page(["1 11 completed success"])]);
  assert.equal(paged.status, 0, paged.out);
  assert.deepEqual(paged.pages, [1, 2], "a full page moves on to the next page");
  const newestLater = runWait([page(["1 11 completed failure"], 10), page(["2 40 completed success"], 3)]);
  assert.equal(newestLater.status, 0, newestLater.out);
  assert.deepEqual(newestLater.pages, [1, 2], "every page is read before the newest shard is chosen");
  const retriedPage = runWait([page([], 10), "502", page([], 10), page(["1 11 in_progress null"]), page(["1 11 completed success"])]);
  assert.equal(retriedPage.status, 0, retriedPage.out);
  assert.deepEqual(retriedPage.pages, [1, 2, 1, 2, 1], "a failed page read starts the next poll from page 1");
  const missing = runWait([page([], 10), page([], 0)]);
  assert.equal(missing.status, 1, missing.out);
  assert.match(missing.out, /this run has no mutation-ratchet-shard job/);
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

test("W1-T15950 mutation-split: the CLI writes the split as GitHub outputs, and refuses what it cannot split", async () => {
  const script = join(repoRoot(), "scripts", "mutation-split.mjs");
  const outputs = (stdout: string) => Object.fromEntries(stdout.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const ok = spawnSync(process.execPath, [script, MUTATED], { cwd: repoRoot(), encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  const out = outputs(ok.stdout);
  const line = Number(/:1-(\d+)$/.exec(out.first ?? "")?.[1]);
  assert.equal(out.first, `${MUTATED}:1-${line}`);
  assert.equal(out.second, `${MUTATED}:${line + 1}-99999`);
  assert.ok(Number(out.total) > 0);
  const usage = spawnSync(process.execPath, [script], { cwd: repoRoot(), encoding: "utf8" });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /usage: node scripts\/mutation-split\.mjs <file>\.\.\. \| --config/);
  assert.throws(() => chooseSplit([[1, 1]], 3), /1 mutant\(s\) — nothing to split/);
  assert.throws(() => chooseSplit([[1, 3], [2, 3]], 3), /no line separates the mutants/);
  assert.throws(() => planSplit([{ file: "a", spans: [[1, 1]], lineCount: 3 }]), /1 mutant\(s\) — nothing to split/);
  assert.throws(() => planSplit([{ file: "a", spans: [[1, 3], [2, 3]], lineCount: 3 }]), /no line separates the mutants/);

  // The --merge mode CI runs: it writes the merged report, and exits 1 on a count that is not the whole set's.
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}mutation-split-`));
  try {
    const mutants = (lines: number[]) => ({ mutants: lines.map((l) => ({ location: { start: { line: l }, end: { line: l } } })) });
    const at = (name: string, files: Record<string, number[]>) => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify({ files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, mutants(v)])) }));
      return path;
    };
    const a = at("a.json", { f: [1, 2, 9] });
    const b = at("b.json", { f: [2, 8, 9] });
    const merged = join(dir, "out.json");
    const run = (...args: string[]) => spawnSync(process.execPath, [script, "--merge", ...args], { encoding: "utf8" });
    const one = run(a, b, "f:1-5", "f:6-99999", "4", merged);
    assert.equal(one.status, 0, one.stderr);
    assert.match(one.stdout, /merged both halves: 4 of 4 mutants/);
    const lines = (path: string, k: string) => JSON.parse(readFileSync(path, "utf8")).files[k].mutants.map((m: { location: { start: { line: number } } }) => m.location.start.line);
    assert.deepEqual(lines(merged, "f"), [1, 2, 8, 9]);
    // Two files: the second half holds the rest of f and all of g; a stale g mutant in the first half is dropped.
    const a2 = at("a2.json", { f: [1, 2, 9], g: [3] });
    const b2 = at("b2.json", { f: [2, 8, 9], g: [3, 4] });
    const two = run(a2, b2, "f:1-5", "f:6-99999,g", "6", merged);
    assert.equal(two.status, 0, two.stderr);
    assert.deepEqual([lines(merged, "f"), lines(merged, "g")], [[1, 2, 8, 9], [3, 4]]);
    const short = run(a, b, "f:1-5", "f:6-99999", "5", merged);
    assert.equal(short.status, 1);
    assert.match(short.stderr, /merged 4 mutants, but Stryker instruments 5/);
    const noOut = run(a);
    assert.equal(noOut.status, 1);
    assert.match(noOut.stderr, /usage: node scripts\/mutation-split\.mjs --merge/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(parseSpec("a.ts:1-20,b.ts"), { "a.ts": [1, 20], "b.ts": [1, Infinity] });
  assert.throws(() => parseSpec("a.ts:1-2,a.ts:3-4"), /appears twice in one half/);
  assert.throws(() => parseSpec("a.ts:1-2,"), /is not a path or a path:start-end range/);

  // ProjectReader recursively crawls the current project. Keep that crawl in a private fixture so a
  // parallel suite removing its own shadow checkout cannot race the directory walk.
  const project = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}mutation-selection-project-`));
  const OTHER = "src/lib/block-reason.ts";
  const fixtureFile = (path: string, source = "export const value = (a: number, b: number) => a > 1 && b < 5 ? a + b : a - b;\n") => {
    const absolute = join(project, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, source);
  };
  try {
  fixtureFile(MUTATED, readFileSync(join(repoRoot(), MUTATED), "utf8"));
  fixtureFile(OTHER);
  fixtureFile("src/lib/block-extra.ts");
  // --config: the halves come from every file the private fixture's Stryker config mutates.
  const fixtureConfig = join(project, "stryker.conf.json");
  writeFileSync(fixtureConfig, JSON.stringify({ mutate: [MUTATED] }));
  const fromConfig = spawnSync(process.execPath, [script, "--config", fixtureConfig], { cwd: project, encoding: "utf8" });
  assert.equal(fromConfig.status, 0, fromConfig.stderr);
  assert.equal(fromConfig.stdout, ok.stdout, "the configured one-file set splits exactly as the file does");
  // mutatedFiles asks Stryker's own ProjectReader, which reads from the current directory.
  const selected = async (mutate: unknown) => {
    const previous = process.cwd();
    process.chdir(project);
    try {
      return await mutatedFiles({ mutate });
    } finally {
      process.chdir(previous);
    }
  };
  assert.deepEqual(await selected([MUTATED]), [MUTATED]);
  assert.deepEqual(await selected([OTHER, MUTATED]), [OTHER, MUTATED].sort());
  assert.deepEqual(await selected(["src/lib/classif*.ts"]), [MUTATED]);
  assert.deepEqual(await selected(["src/lib/{classify,block-reason}.ts", `!${OTHER}`]), [MUTATED]);
  // Order matters as Stryker reads it (review of #21633): an exclusion removes only what came before it, and a later
  // entry adds a file back.
  const reAdded = await selected(["src/lib/block-*.ts", "!src/lib/block-*.ts", OTHER, MUTATED]);
  assert.deepEqual(reAdded, [OTHER, MUTATED].sort(), "a file excluded and then named again is mutated");
  const wideThenNarrow = await selected(["src/lib/b*.ts", "!src/lib/block-*.ts", OTHER, MUTATED]);
  assert.ok(wideThenNarrow.includes(OTHER) && wideThenNarrow.includes(MUTATED), "the re-added file and the later file are both selected");
  assert.ok(wideThenNarrow.filter((f) => f.startsWith("src/lib/block-")).length === 1, "the other excluded files stay excluded");
  for (const [mutate, why] of [
    [[], /non-empty list of paths or globs/],
    [undefined, /non-empty list of paths or globs/],
    [[`${MUTATED}:1-10`], /carries a range of its own/],
    [["src/lib/no-such-module.ts"], /selects no file to mutate/],
    [[MUTATED, `!${MUTATED}`], /selects no file to mutate/],
  ] as const) {
    await assert.rejects(() => selected(mutate), why, JSON.stringify(mutate));
  }

  // The scope-widening path the mutation baseline documents (review of #21633): a second file in mutate is split
  // across the halves, never refused, and every mutant of both files lands in exactly one half.
    const wide = join(project, "wide.json");
    writeFileSync(wide, JSON.stringify({ mutate: ["src/lib/block-*.ts", "!src/lib/block-*.ts", OTHER, MUTATED] }));
    const split = spawnSync(process.execPath, [script, "--config", wide], { cwd: project, encoding: "utf8" });
    assert.equal(split.status, 0, split.stderr);
    const halvesOut = outputs(split.stdout);
    const first = parseSpec(halvesOut.first!);
    const second = parseSpec(halvesOut.second!);
    assert.deepEqual([...new Set([...Object.keys(first), ...Object.keys(second)])].sort(), [OTHER, MUTATED].sort(), "both configured files are mutated");
    let expected = 0;
    for (const file of [OTHER, MUTATED]) {
      const spans = await mutantSpans(file, readFileSync(join(project, file), "utf8"));
      expected += spans.length;
      const holders = spans.map(([s0, e0]) => [first, second].filter((h) => h[file] !== undefined && s0 >= h[file]![0] && e0 <= h[file]![1]).length);
      assert.ok(holders.every((n) => n === 1), `every mutant of ${file} is in exactly one half`);
    }
    assert.equal(Number(halvesOut.total), expected, "the total counts both files");
    const bad = join(project, "bad.json");
    writeFileSync(bad, JSON.stringify({ mutate: [`${MUTATED}:1-10`] }));
    const refused = spawnSync(process.execPath, [script, "--config", bad], { cwd: project, encoding: "utf8" });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /carries a range of its own/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
  // planSplit keeps whole files whole on either side of the cut.
  const two = [
    { file: "a", spans: [[1, 1], [2, 2]] as Array<[number, number]>, lineCount: 3 },
    { file: "b", spans: [[1, 1], [2, 2]] as Array<[number, number]>, lineCount: 3 },
  ];
  assert.deepEqual([planSplit(two).first, planSplit(two).second], ["a", "b"]);
  const three = [{ file: "a", spans: [[1, 1]] as Array<[number, number]>, lineCount: 2 }, { file: "b", spans: [[1, 1], [2, 2], [3, 3]] as Array<[number, number]>, lineCount: 4 }];
  assert.deepEqual([planSplit(three).first, planSplit(three).second], ["a,b:1-1", "b:2-99999"]);
});
