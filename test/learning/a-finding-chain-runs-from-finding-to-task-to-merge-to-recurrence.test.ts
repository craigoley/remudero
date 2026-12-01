/**
 * W1-T15383 — a finding chain runs from finding to task to merge to recurrence.
 *
 * ci-lesson-recurrence.ts judges a lesson on any PR numbered above its highest evidence PR and counts it landed when
 * its shard is on main; review-finding-outcomes.ts follows a finding only across heads of one PR. The learning chain
 * opens each lesson's window at its task's own merge (a merged PR's `Remudero-Task` trailer), keys review findings by
 * a task-free class, and reads `unmeasurable` until a merged task has an observed later PR to judge against.
 *
 * Every criterion below runs through the PRODUCTION path: `fieldTrialsCommand` reads the filed lesson shards from the
 * plan directory on disk, the GitHub store file (merged PRs and their trailers) and each source's ledger directory
 * (written with the shared test/helpers/ledger-fixture.ts and read by the command's own default reader), projects raw
 * rows shaped by their real writers (fix.ts's fix.dispatch with `repair_pr_url`, review-findings.ts's review.finding),
 * and the assertions read the snapshot file the command wrote.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { collectCiFailureCorpus, type CorpusPr } from "#src/lib/ci-failure-corpus.js";
import { readCiPrGraphql } from "#src/lib/ci-learning-graphql.js";
import { buildFieldTrialsFlowSnapshot, fieldTrialsCommand, readFieldTrialsLedger } from "#src/lib/field-trials-flow.js";
import { emptyRepoStore, type GithubPull, type GithubRepoStore } from "#src/lib/field-trials-github.js";
import { measureGateFireRates, recordGateFireRates } from "#src/lib/gate-fire-rate.js";
import { deriveLearningChain, reviewFindingClassKey, type LearningChainPull, type LearningChainReport } from "#src/lib/learning-chain.js";
import { ciLearningShardYaml, mintCiLearningShards } from "#src/lib/measurement-cadence.js";
import { opsCatalogBlobCacheDir, opsCatalogLastGoodFile } from "#src/lib/ops-catalog-source.js";
import { interventionLedgerLine, type OperatorInterventionRow } from "#src/lib/operator-interventions.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const REPO = "acme/core";
const SIDE = "acme/side";
// A year behind the host clock, so the real reader's future-dated guard never drops a fixture row.
const T = (day: number, hour = 0) => new Date(Date.UTC(2025, 10, day, hour)).toISOString();

/** A row with an unparseable timestamp: the real reader skips it and marks the whole read `observed-partial`. */
const UNDATED = { ts: "not-a-time", step: "noop" };
const partial = (rows: Record<string, unknown>[]) => [...rows, UNDATED];

function pull(number: number, createdAt: string, fields: Partial<GithubPull> = {}): GithubPull {
  return { nodeId: `node-${number}`, number, state: fields.mergedAt ? "closed" : "open", createdAt, updatedAt: createdAt,
    mergedAt: null, closedAt: fields.mergedAt ?? null, headRef: `feature-${number}`, headSha: `sha-${number}`,
    mergeCommitSha: fields.mergedAt ? `merge-${number}` : null, trailerTaskIds: [], revertsPr: null, authorClass: "bot",
    detail: { state: "pending" }, ...fields };
}

function storeOf(pulls: GithubPull[]): GithubRepoStore {
  const store = emptyRepoStore();
  for (const item of pulls) store.pulls[item.nodeId] = item;
  return store;
}

/** fix.ts's fix.dispatch as the real writer emits it: the PR only in `repair_pr_url` (fixReceipt.joinFields()). */
const gateRed = (pr: number, ts: string, check = "unit-tests", repo = REPO) => ({ ts, step: "fix.dispatch", task_id: `task-${pr}`,
  round_id: `round-${pr}`, repair_pr_url: `https://github.com/${repo}/pull/${pr}`, repair_round_id: `round-${pr}`, strike: 1,
  head_sha: `sha-${pr}`, ci_failures: [{ check, signature: null, tests: [], excerpt: null, tail_source: null }] });

/** A review-unmet fix round: fix.dispatch with no CI failures read. It observes no CI outcome. */
const reviewRound = (pr: number, ts: string) => ({ ...gateRed(pr, ts), ci_failures: [], unmet_count: 1 });

/** Decoded check runs this PR's own head branch triggered (the GraphQL decoder's `pullRequestHead` binding). */
function checked(number: number, checks: Record<string, string>, startedAt = T(7)): CorpusPr {
  return { number, commits: [{ sha: `sha-${number}`, rollup: Object.entries(checks).map(([name, conclusion]) =>
    ({ name, status: "COMPLETED", conclusion, startedAt, pullRequestHead: true as const })) }] };
}

/** A GraphQL CheckRun with the check suite's matching PRs and the workflow run's trigger. */
const checkRunNode = (name: string, conclusion: string, startedAt: string, suite: { branch: string; workflow: [number, string]; run: number; prs?: number[]; event?: string }) => ({
  __typename: "CheckRun", name, status: "COMPLETED", conclusion, startedAt, completedAt: startedAt, databaseId: suite.run * 10,
  checkSuite: { branch: { name: suite.branch }, matchingPullRequests: {
    totalCount: suite.prs?.length ?? 1, nodes: (suite.prs ?? [110]).map((number) => ({ number })),
  }, workflowRun: { databaseId: suite.run, event: suite.event ?? "pull_request",
    workflow: { databaseId: suite.workflow[0], name: suite.workflow[1] } } } });

/** One PR's single commit decoded by the PRODUCTION GraphQL decoder, readCiPrGraphql. */
async function decoded(number: number, nodes: unknown[], headRefName = `feature-${number}`): Promise<CorpusPr> {
  return { number, commits: await readCiPrGraphql("acme", "core", number, async () => ({
    data: { repository: { pullRequest: { headRefName, commits: { pageInfo: { hasNextPage: false }, nodes: [{ commit: {
      oid: `sha-shared-${number}`, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes } },
    } }] } } } },
  })) };
}

/** review-findings.ts's review.finding as the real writer emits it. */
const finding = (pr: number, ts: string, taskId: string | null, mechanism: string, criterion = 0) => ({
  ts, step: "review.finding", ...(taskId ? { task_id: taskId } : {}), pr_url: `https://github.com/${REPO}/pull/${pr}`,
  head_sha: `sha-${pr}-${criterion}`, finding_id: `finding-${pr}-${criterion}`, lineage_key: `lineage-${pr}-${criterion}`,
  criterion_index: criterion, category: "correctness", severity: "high", mechanism, remedy: "await it",
  anchor: { kind: "changed", path: "src/lib/ledger.ts", line: 40 + criterion, status: "verified" }, capture_state: "verified" });

function taskShard(id: string, origin: string, evidencePrs?: number[]): string {
  const evidence = evidencePrs === undefined ? "" : `  ci_learning_prs: ${JSON.stringify(evidencePrs)}\n`;
  return `- id: ${id}\n  title: "A fixture task"\n  repo: remudero\n  type: implement\n  origin: "${origin}"\n${evidence}`;
}

/** The lesson for gate `unit-tests`, derived from PRs 100 and 101, implemented by W1-LESSON. */
const LESSON_SHARD = taskShard("W1-LESSON", "ci-learning:101:unit-tests", [100, 101]);
const PLAIN_SHARD = taskShard("W1-PLAIN", "operator-session#plan");

interface Run {
  shards?: Record<string, string> | null;
  pulls: Record<string, GithubPull[]>;
  /** Raw rows per source label (`core` is acme/core, any other acme/side), written to that source's state directory
   *  with writeLedger; `null` passes the source with no --ledger at all. */
  rows: Record<string, Record<string, unknown>[] | null>;
  /** A source label whose ledger read throws: the command's ledger-read-failed arm. */
  readFails?: string;
  ciPrs?: CorpusPr[];
}

/** Run `rmd field-trials --offline` over shards on disk and a GitHub store file; return the snapshot it wrote. */
async function runFieldTrials({ shards = { "W1-LESSON.yaml": LESSON_SHARD, "W1-PLAIN.yaml": PLAIN_SHARD }, pulls, rows, readFails, ciPrs }: Run) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}learning-chain-command-`));
  try {
    if (shards !== null) {
      mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
      writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
      for (const [name, text] of Object.entries(shards)) writeFileSync(join(root, "plan", "tasks.d", name), text);
    }
    const out = join(root, "out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "field-trials-github-v1.json"), JSON.stringify({ version: "field-trials-github-v1",
      repos: Object.fromEntries(Object.entries(pulls).map(([repo, list]) => [repo, storeOf(list)])) }));
    const args = ["--offline", "--out-dir", out];
    for (const [label, list] of Object.entries(rows)) {
      args.push("--source", `${label}=${label === "core" ? REPO : SIDE}`);
      if (list === null) continue;
      const dir = join(root, `state-${label}`);
      const receipts: Record<string, unknown>[] = [];
      if (label === "core" && ciPrs) {
        const window = { prs: ciPrs };
        recordGateFireRates(measureGateFireRates(window), dir, (step, row) => receipts.push({ ts: T(15), step, ...row }),
          T(15), window);
      }
      writeLedger([...list, ...receipts], { dir });
      args.push("--ledger", `${label}=${dir}`);
    }
    await fieldTrialsCommand(args, buildFieldTrialsFlowSnapshot, { repoRoot: root, nowIso: T(30), resolveConfig: () => ({ root }),
      ...(readFails === undefined ? {} : { readLedger: async (dir: string) => {
        if (dir.endsWith(`state-${readFails}`)) throw new Error("EIO");
        return readFieldTrialsLedger(dir);
      } }),
      print: () => undefined, printError: () => undefined });
    const saved = JSON.parse(readFileSync(join(out, "field-trials-flow-v1.json"), "utf8"));
    return { chain: saved.families.learningChain as LearningChainReport, reasons: saved.reasons as string[] };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const core = (list: Record<string, unknown>[]) => ({ core: list });

test("W1-T15383 criterion 1: a chain's recurrence window opens at the lesson task's merge", async () => {
  // PR 105 opened (and went red on the lesson's gate) BEFORE the lesson's implementation merged: it sits above the
  // evidence watermark (101) but could not have been taught by the lesson. PR 110 opened after the merge; its only CI
  // red was another gate, and the corpus observed the lesson's own gate green.
  const pulls = { [REPO]: [pull(105, T(2)), pull(107, T(3), { mergedAt: T(5), trailerTaskIds: ["W1-LESSON"] }), pull(110, T(6))] };
  const observedGreen = [checked(110, { "unit-tests": "SUCCESS", lint: "FAILURE" })];
  const held = (await runFieldTrials({ pulls, rows: core([gateRed(105, T(4)), gateRed(110, T(7), "lint")]), ciPrs: observedGreen })).chain;
  assert.equal(held.lessonsSupplied, true, "the command read the filed lesson shards");
  assert.equal(held.chains.length, 1, "one chain row per finding-class origin; the operator-origin shard is none");
  const [chain] = held.chains;
  assert.equal(chain!.class, "ci:unit-tests", "the finding class, from the ci-learning origin");
  assert.equal(chain!.taskId, "W1-LESSON", "the filed task");
  assert.equal(chain!.mergedAt, T(5), "that task's merge, from the merged PR's Remudero-Task trailer");
  assert.equal(chain!.mergedPr, `${REPO}#107`);
  assert.deepEqual(chain!.evidence.evidencePrs, [100, 101]);
  assert.equal(chain!.evidence.exposedPrs, 1, "only PR 110 opened after the merge");
  assert.deepEqual(chain!.evidence.recurredPrs, [], "PR 105 predates the merge and is not a recurrence");
  assert.equal(chain!.verdict, "held");

  const sharedOrigin = "ci-learning:5289:ci-gate";
  const duplicateShards = {
    "W1-T3539.yaml": taskShard("W1-T3539", sharedOrigin, [5289]),
    "W1-T3589.yaml": taskShard("W1-T3589", sharedOrigin, [5289]),
  };
  const duplicates = await runFieldTrials({ shards: duplicateShards, rows: core([gateRed(109, T(7), "ci-gate")]),
    pulls: { [REPO]: [pull(107, T(3), { mergedAt: T(5), trailerTaskIds: ["W1-T3589"] }),
      pull(109, T(6), { mergedAt: T(8), trailerTaskIds: ["W1-T3539"] })] } });
  assert.deepEqual(duplicates.chain.chains.map((row) => [row.origin, row.taskId, row.mergedPr, row.verdict]),
    [[sharedOrigin, "W1-T3589", `${REPO}#107`, "unmeasurable"]]);
  const notImplemented = await runFieldTrials({ shards: duplicateShards, rows: core([]), pulls: { [REPO]: [] } });
  assert.deepEqual(notImplemented.chain.chains.map((row) => [row.origin, row.taskId, row.verdict]),
    [[sharedOrigin, "W1-T3539", "unmeasurable"]]);

  // The same gate red on a PR opened after the merge — named only by the real writer's repair_pr_url — is a recurrence,
  // wherever its number sits.
  const recurred = (await runFieldTrials({ pulls, rows: core([gateRed(105, T(4)), gateRed(110, T(7))]) })).chain;
  assert.equal(recurred.chains[0]!.verdict, "recurred");
  assert.deepEqual(recurred.chains[0]!.evidence.recurredPrs, [`${REPO}#110`]);

  // The repair lane keeps only lint. The same unfiltered corpus the CI-learning rung uses saw
  // ci-gate fail too, so this lesson recurred even though no repair dispatch names its gate.
  const downstream = (await runFieldTrials({ pulls, rows: core([gateRed(110, T(7), "lint")]),
    shards: { "W1-LESSON.yaml": taskShard("W1-LESSON", "ci-learning:101:ci-gate", [101]) },
    ciPrs: [checked(110, { "ci-gate": "FAILURE", lint: "FAILURE" })] })).chain.chains[0]!;
  assert.equal(downstream.verdict, "recurred");
  assert.deepEqual(downstream.evidence.recurredPrs, [`${REPO}#110`]);

  // W1-T6334 came from the remudero-review commit status. The actual publisher receipt attributes it to a PR.
  const reviewShards = { "W1-T6334.yaml": taskShard("W1-T6334", "ci-learning:9717:remudero-review", [9717]) };
  const reviewPulls = { [REPO]: [...pulls[REPO]!, pull(109, T(3), { mergedAt: T(5), trailerTaskIds: ["W1-T6334"] })] };
  const reviewPosted = { ts: T(7), step: "review.posted", context: "remudero-review", state: "failure",
    head_sha: "sha-110", pr_url: `https://github.com/${REPO}/pull/110` };
  const status = await decoded(110, [{ __typename: "StatusContext", context: "remudero-review", state: "FAILURE", createdAt: T(7) }]);
  for (const receipt of [[], [{ ...reviewPosted, ts: T(1) }], [{ ...reviewPosted, pr_url: `https://github.com/${SIDE}/pull/110` }]]) {
    const unbound = await runFieldTrials({ pulls: reviewPulls, rows: core(receipt), shards: reviewShards, ciPrs: [status] });
    assert.equal(unbound.chain.chains[0]!.verdict, "unmeasurable");
  }
  const reviewRed = await runFieldTrials({ pulls: reviewPulls, rows: core(partial([reviewPosted])), shards: reviewShards, ciPrs: [status] });
  assert.equal(reviewRed.chain.chains[0]!.verdict, "recurred");
  assert.deepEqual(reviewRed.chain.chains[0]!.evidence.recurredPrs, [`${REPO}#110`]);
  const reviewGreen = await runFieldTrials({ pulls: reviewPulls, rows: core([{ ...reviewPosted, state: "success" }]), shards: reviewShards });
  assert.equal(reviewGreen.chain.chains[0]!.verdict, "held");

  // Review C1 replay (PR #17793): two workflows, ci.yml and ci-gate.yml, both publish a check named `ci-gate`. The
  // ci.yml run failed; the ci-gate.yml run succeeded later. Through the production GraphQL decoder each run is keyed
  // by workflow plus name, so the later success of one workflow cannot erase the other's failure.
  const ciGateShards = { "W1-LESSON.yaml": taskShard("W1-LESSON", "ci-learning:101:ci-gate", [101]) };
  const ciYml = { branch: "feature-110", workflow: [11, "ci"] as [number, string], run: 501 };
  const gateYml = { branch: "feature-110", workflow: [12, "ci-gate"] as [number, string], run: 502 };
  const twoWorkflows = (await runFieldTrials({ pulls, rows: core([]), shards: ciGateShards, ciPrs: [await decoded(110, [
    checkRunNode("ci-gate", "FAILURE", T(7), ciYml), checkRunNode("ci-gate", "SUCCESS", T(7, 1), gateYml)])] })).chain.chains[0]!;
  assert.equal(twoWorkflows.verdict, "recurred", "another workflow's later success does not erase ci.yml's failure");
  assert.deepEqual(twoWorkflows.evidence.recurredPrs, [`${REPO}#110`]);
  // Control: a re-run of the SAME workflow does supersede its own failure.
  const rerun = (await runFieldTrials({ pulls, rows: core([]), shards: ciGateShards, ciPrs: [await decoded(110, [
    checkRunNode("ci-gate", "FAILURE", T(7), ciYml), checkRunNode("ci-gate", "SUCCESS", T(7, 1), { ...ciYml, run: 503 })])] })).chain.chains[0]!;
  assert.equal(rerun.verdict, "held");

  const handFix = (number: number, at: string, file = "src/lib/ledger.ts"): OperatorInterventionRow =>
    ({ at, surface: "pr", action: "push", target: `pr#${number}`, actor: "operator_craig",
      cause_class: "ci-gate:owner:lint-failed", source: "fixture", evidence: { files: [file] } });
  const origins = [handFix(100, T(1)), handFix(101, T(2))];
  const draft = mintCiLearningShards(collectCiFailureCorpus({ prs: [] }), [], { rows: origins, now: new Date(T(3)) }).drafts[0]!;
  const handFixRun = {
    pulls: { [REPO]: [...pulls[REPO]!, pull(111, T(7))] },
    shards: { "W1-LESSON.yaml": ciLearningShardYaml(draft, "W1-LESSON") },
  };
  const attempts = [handFix(105, T(6)), handFix(110, T(7), "src/lib/other.ts")];
  const withHandFixes = (rows: OperatorInterventionRow[]) => core([
    { ts: T(8), step: "operator.intervention" },
    ...rows.map((row) => ({ ts: row.at, ...interventionLedgerLine(row) })),
  ]);
  const handUnseen = (await runFieldTrials({ ...handFixRun, rows: withHandFixes(attempts) })).chain.chains[0]!;
  assert.equal(handUnseen.class, "hand-fix:ci-gate:owner:lint-failed@src/lib/ledger.ts");
  assert.equal(handUnseen.mergedPr, `${REPO}#107`);
  assert.equal(handUnseen.verdict, "unmeasurable");
  const handRecurred = (await runFieldTrials({ ...handFixRun, rows: withHandFixes([...attempts, handFix(111, T(8))]) })).chain.chains[0]!;
  assert.equal(handRecurred.verdict, "recurred");
  assert.deepEqual(handRecurred.evidence.recurredPrs, [`${REPO}#111`]);

  // Two filed lesson origins are two chain rows, each with its own task and merge.
  const two = (await runFieldTrials({ pulls: { [REPO]: [...pulls[REPO]!, pull(108, T(3), { mergedAt: T(6, 12), trailerTaskIds: ["W1-LINT"] })] },
    shards: { "W1-LESSON.yaml": LESSON_SHARD, "W1-LINT.yaml": taskShard("W1-LINT", "ci-learning:102#r1:lint", [102]) },
    rows: core([gateRed(110, T(7), "lint")]), ciPrs: observedGreen })).chain;
  assert.deepEqual(two.chains.map((row) => [row.class, row.taskId, row.mergedPr, row.verdict]),
    [["ci:lint", "W1-LINT", `${REPO}#108`, "unmeasurable"], ["ci:unit-tests", "W1-LESSON", `${REPO}#107`, "held"]],
    "PR 110 opened before W1-LINT merged, so it cannot judge that lesson");
});

test("W1-T15383 criterion 2: a review finding class recurring on another task's PR is counted", async () => {
  // One defect raised on two tasks' PRs in different words: case, punctuation and line numbers differ, and so does
  // every PR-scoped lineage key and criterion. The task-free class key is the same.
  const first = "The ledger write at line 41 is not awaited, so the reader races it.";
  const second = "the ledger write at line 52 is NOT awaited -- so the reader races it";
  const at = (path: string, mechanism: unknown) => reviewFindingClassKey({ category: "correctness", path, mechanism });
  assert.equal(at("src/lib/ledger.ts", first), at("src/lib/ledger.ts", second));
  assert.notEqual(at("src/lib/ledger.ts", first), at("src/lib/other.ts", first));
  assert.equal(at("src/lib/ledger.ts", 42), null);

  const pulls = { [REPO]: [pull(201, T(2)), pull(202, T(3)), pull(203, T(4))] };
  const plainOnly = { "W1-PLAIN.yaml": PLAIN_SHARD };
  // The "no filed lesson" condition is evaluated in production: the command read a shard set holding no lesson of it.
  const twoTasks = (await runFieldTrials({ pulls, shards: plainOnly,
    rows: core([finding(201, T(2), "W1-A", first), finding(202, T(3), "W1-B", second, 1)]) })).chain;
  assert.equal(twoTasks.lessonsSupplied, true);
  assert.equal(twoTasks.reviewClassesSeen, 1, "positive control: the fold saw the review class");
  assert.equal(twoTasks.unlessonedRecurringReviewClasses, 1);

  // Two heads of ONE task's PR are not a recurrence across tasks.
  const oneTask = (await runFieldTrials({ pulls, shards: plainOnly,
    rows: core([finding(201, T(2), "W1-A", first), finding(201, T(3), "W1-A", second, 1)]) })).chain;
  assert.equal(oneTask.reviewClassesSeen, 1);
  assert.equal(oneTask.unlessonedRecurringReviewClasses, 0);
  const untasked = await runFieldTrials({ pulls, shards: plainOnly,
    rows: core([finding(201, T(2), "PR-201", first), finding(202, T(3), "PR-202", second, 1)]) });
  assert.equal(untasked.chain.reviewClassesSeen, 1);
  assert.equal(untasked.chain.unlessonedRecurringReviewClasses, 0);
  const pending = await runFieldTrials({ pulls: { [REPO]: [pull(201, T(2)), pull(202, T(3), { headRef: "run-PR-pending-1" })] },
    shards: plainOnly, rows: core([finding(201, T(2), "W1-A", first), finding(202, T(3), "PR-pending", second)]) });
  assert.equal(pending.chain.reviewClassesSeen, 1);
  assert.equal(pending.chain.unlessonedRecurringReviewClasses, 0);
  for (const cache of [[], [pull(201, T(2), { headRef: "run-RETRO-123" }), pull(202, T(3), { headRef: "run-RETRO-456" })]]) {
    const retro = await runFieldTrials({ pulls: { [REPO]: cache }, shards: plainOnly,
      rows: core([finding(201, T(2), "RETRO-123", first), finding(202, T(3), "RETRO-456", second)]) });
    assert.equal(retro.chain.reviewClassesSeen, 1);
    assert.equal(retro.chain.unlessonedRecurringReviewClasses, 0);
  }
  // Review C2 replay: PR 202 raised the class while untasked, then — after a PR body edit added a trailer and the next
  // `rmd review` resolved task W1-B — raised a DIFFERENT class. Only task W1-A ever raised the first class: each finding
  // belongs to the task in force when it was recorded, never to the PR's current task.
  const retasked = (otherTask: string) => runFieldTrials({ pulls, shards: plainOnly, rows: core([finding(201, T(2), "W1-A", first),
    finding(202, T(3), otherTask, second, 1), finding(202, T(4), "W1-B", "the cache key omits the tenant", 2)]) });
  const assignedLater = (await retasked("PR-202")).chain;
  assert.equal(assignedLater.reviewClassesSeen, 2, "positive control: both classes were seen");
  assert.equal(assignedLater.unlessonedRecurringReviewClasses, 0, "the untasked raising is not task W1-B's");
  assert.equal((await retasked("W1-B")).chain.unlessonedRecurringReviewClasses, 1, "control: raised under W1-B, it recurs");
  for (const secondFinding of [finding(201, T(3), "W1-B", second, 1), finding(202, T(3), null, second, 1)]) {
    const ambiguous = await runFieldTrials({ pulls, shards: plainOnly, rows: core([finding(201, T(2), "W1-A", first), secondFinding]) });
    assert.equal(ambiguous.chain.unlessonedRecurringReviewClasses, 0);
  }

  // A lesson of that class FILED AS A PLAN SHARD removes it from the unlessoned count and becomes a chain of its own,
  // whose window opens at its merge: PR 203 opened after it and raised the class again.
  const key = at("src/lib/ledger.ts", first)!;
  const lessoned = (await runFieldTrials({ pulls: { [REPO]: [...pulls[REPO]!, pull(204, T(1), { mergedAt: T(3, 12), trailerTaskIds: ["W1-REVIEW-LESSON"] })] },
    shards: { ...plainOnly, "W1-REVIEW-LESSON.yaml": taskShard("W1-REVIEW-LESSON", `review-finding:${key}`) },
    rows: core([finding(201, T(2), "W1-A", first), finding(202, T(3), "W1-B", second, 1), finding(203, T(5), "W1-C", first)]) })).chain;
  assert.equal(lessoned.unlessonedRecurringReviewClasses, 0);
  assert.equal(lessoned.chains.length, 1);
  assert.equal(lessoned.chains[0]!.class, `review:${key}`);
  assert.equal(lessoned.chains[0]!.evidence.exposedPrs, 1, "only PR 203 opened after the review lesson merged");
  assert.deepEqual(lessoned.chains[0]!.evidence.recurredPrs, [`${REPO}#203`]);
  assert.equal(lessoned.chains[0]!.verdict, "recurred");

  // No readable shard set: "no filed lesson" cannot be evaluated, so no count is claimed and the snapshot says why.
  const unread = await runFieldTrials({ pulls, shards: null,
    rows: core([finding(201, T(2), "W1-A", first), finding(202, T(3), "W1-B", second, 1)]) });
  assert.equal(unread.chain.lessonsSupplied, false);
  assert.equal(unread.chain.unlessonedRecurringReviewClasses, null);
  assert.ok(unread.reasons.includes("learning-chain:lesson-catalog-incomplete"), unread.reasons.join(","));
});

test("W1-T15383 criterion 3: an unmerged lesson task is unmeasurable not held", async () => {
  // Later PRs exist and none went red on the gate: a shard-on-main reading would call this held.
  const unmerged = (await runFieldTrials({ pulls: { [REPO]: [pull(105, T(2)), pull(107, T(3), { trailerTaskIds: ["W1-LESSON"] }), pull(110, T(6))] },
    rows: core([gateRed(110, T(7), "lint")]) })).chain.chains[0]!;
  assert.equal(unmerged.verdict, "unmeasurable");
  assert.equal(unmerged.evidence.reason, "task-not-merged");
  assert.equal(unmerged.mergedAt, undefined);

  // Merged, but no PR has opened since: nothing has been exposed, so nothing has held.
  const merged = pull(107, T(3), { mergedAt: T(5), trailerTaskIds: ["W1-LESSON"] });
  const pending = (await runFieldTrials({ pulls: { [REPO]: [pull(105, T(2)), merged] }, rows: core([gateRed(105, T(4))]) })).chain;
  assert.equal(pending.chains[0]!.verdict, "unmeasurable");
  assert.equal(pending.chains[0]!.evidence.reason, "no-pr-opened-after-merge");
  assert.deepEqual(pending.verdicts, { held: 0, recurred: 0, unmeasurable: 1 });

  // A later PR's mere existence is no exposure: no ledger observation on it, or only a review-unmet round that read no CI.
  const later = { [REPO]: [merged, pull(110, T(6))] };
  for (const rows of [[], [reviewRound(110, T(7))], [gateRed(110, T(7), "lint")]]) {
    const chain = (await runFieldTrials({ pulls: later, rows: core(rows) })).chain;
    assert.equal(chain.chains[0]!.verdict, "unmeasurable");
    assert.equal(chain.chains[0]!.evidence.reason, "no-observed-class-exposure");
  }

  // A ledger-read-failed source never folds into held: the lesson merged in acme/core and PR 110 opened after it, but
  // core's ledger could not be read (a second, readable source keeps the snapshot written).
  const failed = await runFieldTrials({ pulls: { ...later, [SIDE]: [] },
    rows: { core: [gateRed(110, T(7), "lint")], side: [] }, readFails: "core" });
  assert.ok(failed.reasons.includes("core:ledger:ledger-read-failed"), failed.reasons.join(","));
  assert.equal(failed.chain.chains[0]!.verdict, "unmeasurable");
  assert.equal(failed.chain.verdicts.held, 0);

  // A source this host holds no ledger for is no exposure either.
  const unprovided = await runFieldTrials({ pulls: { ...later, [SIDE]: [] }, rows: { core: null, side: [] } });
  assert.ok(unprovided.reasons.includes("core:ledger:ledger-not-provided-on-this-host"), unprovided.reasons.join(","));
  assert.equal(unprovided.chain.chains[0]!.verdict, "unmeasurable");
  assert.equal(unprovided.chain.verdicts.held, 0);

  // A partial ledger read cannot stand behind held either — but a recurrence it did see is still a recurrence.
  const ciPrs = [checked(110, { "unit-tests": "SUCCESS" })];
  const fromGraphql = async (startedAt: string, conclusion: string, branch = "feature-110") =>
    decoded(110, [checkRunNode("unit-tests", conclusion, startedAt, { branch, workflow: [21, "unit"], run: 601 })]);
  for (const [startedAt, conclusion] of [[T(4), "SUCCESS"], [T(5, 12), "SUCCESS"], [T(4), "FAILURE"]] as const) {
    const stale = await runFieldTrials({ pulls: later, rows: core([]), ciPrs: [await fromGraphql(startedAt, conclusion)] });
    assert.equal(stale.chain.chains[0]!.evidence.reason, "no-observed-class-exposure");
  }
  const fresh = await runFieldTrials({ pulls: later, rows: core([]), ciPrs: [await fromGraphql(T(6), "SUCCESS")] });
  assert.equal(fresh.chain.chains[0]!.verdict, "held");
  // Review C3 replay: PR 112 shares PR 110's commit. GitHub returns PR 112's run, which checked only PR 112, in PR 110's
  // shared-commit rollup, and it started after PR 110 opened. It ran for PR 112's head branch, not PR 110's, so it is
  // neither an exposure nor a recurrence on PR 110.
  for (const conclusion of ["SUCCESS", "FAILURE"]) {
    const inherited = await runFieldTrials({ pulls: { [REPO]: [...later[REPO]!, pull(112, T(6, 6))] }, rows: core([]),
      ciPrs: [await fromGraphql(T(7), conclusion, "feature-112")] });
    assert.equal(inherited.chain.chains[0]!.verdict, "unmeasurable", `an inherited ${conclusion} run is not PR 110's`);
    assert.equal(inherited.chain.chains[0]!.evidence.reason, "no-observed-class-exposure");
  }
  // PRs 110 and 112 target different bases with one head branch and SHA. The title check for 112 never ran for 110.
  const sharedHead = { headRef: "feature-110", headSha: "sha-shared-110" };
  const sameHead = { [REPO]: [merged, pull(110, T(6), sharedHead), pull(112, T(6, 6), sharedHead)] };
  const titleShards = { "W1-LESSON.yaml": taskShard("W1-LESSON", "ci-learning:101:commitlint", [101]) };
  for (const [prs, event] of [[[112], "pull_request_target"], [[110, 112], "pull_request_target"],
    [[], "pull_request_target"], [[110], "push"]] as const) {
    const sharedRun = await decoded(110, [checkRunNode("commitlint", "SUCCESS", T(7),
      { branch: "feature-110", workflow: [22, "PR title lint"], run: 602, prs: [...prs], event })]);
    const inherited = await runFieldTrials({ pulls: sameHead, rows: core([]), shards: titleShards, ciPrs: [sharedRun] });
    assert.equal(inherited.chain.chains[0]!.verdict, "unmeasurable");
  }
  const exactRun = await decoded(110, [checkRunNode("commitlint", "SUCCESS", T(7),
    { branch: "feature-110", workflow: [22, "PR title lint"], run: 603, prs: [110], event: "pull_request_target" })]);
  const ownTitle = await runFieldTrials({ pulls: sameHead, rows: core([]), shards: titleShards, ciPrs: [exactRun] });
  assert.equal(ownTitle.chain.chains[0]!.verdict, "held");

  for (const conclusion of ["SKIPPED", "NEUTRAL"]) {
    const skipped = await runFieldTrials({ pulls: later, rows: core([]), ciPrs: [checked(110, { "unit-tests": conclusion })] });
    assert.equal(skipped.chain.chains[0]!.evidence.reason, "no-observed-class-exposure");
  }
  const partialRollup = { ...ciPrs[0]!, commits: [...ciPrs[0]!.commits, { sha: "unread-110" }] };
  const unreadableGate = await runFieldTrials({ pulls: later, rows: core([]), ciPrs: [partialRollup] });
  assert.equal(unreadableGate.chain.chains[0]!.verdict, "unmeasurable");
  const partialGreen = await runFieldTrials({ pulls: later, rows: core(partial([])), ciPrs });
  assert.ok(partialGreen.reasons.includes("core:ledger:ledger-source-invalid-timestamp"), partialGreen.reasons.join(","));
  assert.equal(partialGreen.chain.chains[0]!.verdict, "unmeasurable");
  const partialRed = (await runFieldTrials({ pulls: later, rows: core(partial([gateRed(110, T(7))])) })).chain;
  assert.equal(partialRed.chains[0]!.verdict, "recurred");
  assert.equal((await runFieldTrials({ pulls: later, rows: core([]), ciPrs })).chain.chains[0]!.verdict, "held");

  const findingKey = reviewFindingClassKey({ category: "correctness", path: "src/lib/ledger.ts", mechanism: "write races read" });
  const shards = { "W1-LESSON.yaml": taskShard("W1-LESSON", `review-finding:${findingKey}`) };
  const posted = { ts: T(7), step: "review.posted", task_id: "W1-A", pr_url: `https://github.com/${REPO}/pull/110` };
  for (const finding_capture_state of ["unavailable", "partial"]) {
    const unobserved = await runFieldTrials({ pulls: later, shards, rows: core([{ ...posted, finding_capture_state }]) });
    assert.equal(unobserved.chain.chains[0]!.evidence.reason, "no-observed-class-exposure");
  }
  const reviewed = await runFieldTrials({ pulls: later, shards, rows: core([{ ...posted, finding_capture_state: "zero" }]) });
  assert.equal(reviewed.chain.chains[0]!.verdict, "held");
  const captured = { ...posted, finding_capture_state: "captured", finding_verified_count: 1,
    head_sha: "sha-110-0", review_decision_digest: "decision-110" };
  const otherFinding = { ...finding(110, T(7), "W1-A", "unrelated mechanism"), review_decision_digest: "decision-110" };
  const missing = await runFieldTrials({ pulls: later, shards, rows: core([captured]) });
  assert.equal(missing.chain.chains[0]!.verdict, "unmeasurable");
  const seen = await runFieldTrials({ pulls: later, shards, rows: core([captured, otherFinding, otherFinding]) });
  assert.equal(seen.chain.chains[0]!.verdict, "held");
});

test("W1-T15383: an origin that names no finding class is no lesson, and an unsupplied shard set is said so", () => {
  const pulls: LearningChainPull[] = [{ repo: REPO, number: 1, createdAt: T(1), mergedAt: T(2), trailerTaskIds: ["W1-X"] }];
  const report = deriveLearningChain({ rows: [], pulls, tasks: [{ id: "W1-X", origin: "operator-session#plan" }, { id: "W1-Y" }] });
  assert.deepEqual(report.chains, []);
  assert.equal(report.lessonsSupplied, true);
  assert.equal(report.unlessonedRecurringReviewClasses, 0);
  const unsupplied = deriveLearningChain({ rows: [], pulls });
  assert.equal(unsupplied.lessonsSupplied, false);
  assert.equal(unsupplied.unlessonedRecurringReviewClasses, null);
});

test("field-trials reads filed lessons from the public plan and the saved ops catalog", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}learning-chain-catalog-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const out = join(root, "out");
  const write = (path: string, body: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  };
  const publicId = "W1-T1000";
  const opsId = "W1-T1001";
  const key = reviewFindingClassKey({ category: "correctness", path: "src/lib/ledger.ts", mechanism: "write races read" });
  write(join(root, "plan", "tasks.yaml"), "[]\n");
  write(join(root, "plan", "tasks.d", `${publicId}-lesson.yaml`), taskShard(publicId, "ci-learning:101:unit-tests"));
  const pulls = [pull(107, T(3), { mergedAt: T(5), trailerTaskIds: [publicId] }), pull(110, T(6)), pull(111, T(7))];
  write(join(out, "field-trials-github-v1.json"), JSON.stringify({ version: "field-trials-github-v1", repos: { [REPO]: storeOf(pulls) } }));
  const rows = [gateRed(110, T(7)), finding(110, T(8), "W1-A", "write races read"), finding(111, T(8), "W1-B", "write races read")];
  writeLedger(rows, { dir: stateDir });
  const run = async (repoRoot = root) => {
    assert.equal(await fieldTrialsCommand(["--offline", "--source", `core=${REPO}`, "--ledger", `core=${stateDir}`, "--out-dir", out],
      buildFieldTrialsFlowSnapshot, { repoRoot, nowIso: T(30), resolveConfig: () => ({ root }),
        print: () => undefined }), 0);
    return (JSON.parse(readFileSync(join(out, "field-trials-flow-v1.json"), "utf8")) as { families: { learningChain: LearningChainReport } }).families.learningChain;
  };
  const publicOnly = await run();
  assert.deepEqual(publicOnly.chains.map(({ taskId, verdict }) => [taskId, verdict]), [[publicId, "recurred"]]);
  assert.equal(publicOnly.unlessonedRecurringReviewClasses, 1);
  assert.equal((await run(join(root, "missing-checkout"))).lessonsSupplied, false);

  const repository = "acme/ops";
  write(join(stateDir, "plan-destination.json"), JSON.stringify({ repository, kinds: [] }));
  const missing = await run();
  assert.equal(missing.chains.length, 1);
  assert.equal(missing.unlessonedRecurringReviewClasses, null);
  const text = taskShard(opsId, `review-finding:${key}`);
  const blob = createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
  const repositoryId = 1234;
  write(join(opsCatalogBlobCacheDir(stateDir, repositoryId), blob), text);
  write(opsCatalogLastGoodFile(stateDir, repository), JSON.stringify({ version: 1, repository, acceptedAt: Date.parse(T(9)),
    binding: { repositoryId, ref: "refs/heads/main", commit: "1".repeat(40), tasksYamlBlob: blob, shardTreeSha: "", shardBlobs: {} } }));
  const both = await run();
  assert.deepEqual(both.chains.map(({ taskId, verdict }) => [taskId, verdict]), [[publicId, "recurred"], [opsId, "unmeasurable"]]);
  assert.equal(both.unlessonedRecurringReviewClasses, 0);
});
