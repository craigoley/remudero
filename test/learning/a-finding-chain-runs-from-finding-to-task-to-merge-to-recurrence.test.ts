/**
 * W1-T15383 — a finding chain runs from finding to task to merge to recurrence.
 *
 * ci-lesson-recurrence.ts judges a lesson on any PR numbered above its highest evidence PR and counts it landed when
 * its shard is on main; review-finding-outcomes.ts follows a finding only across heads of one PR. The learning chain
 * opens each lesson's window at its task's own merge (a merged PR's `Remudero-Task` trailer), keys review findings by
 * a task-free class, and reads `unmeasurable` until a merged task has a later PR to judge against.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildFieldTrialsFlowSnapshot, fieldTrialsCommand, projectFlowRow, type FieldTrialsLedgerRead } from "#src/lib/field-trials-flow.js";
import { emptyRepoStore, type GithubPull, type GithubRepoStore } from "#src/lib/field-trials-github.js";
import { deriveLearningChain, reviewFindingClassKey, type LearningChainPull } from "#src/lib/learning-chain.js";
import { opsCatalogBlobCacheDir, opsCatalogLastGoodFile } from "#src/lib/ops-catalog-source.js";

const REPO = "acme/core";
const T = (day: number, hour = 0) => new Date(Date.UTC(2026, 10, day, hour)).toISOString();

function observedRead(rows: Record<string, unknown>[]): FieldTrialsLedgerRead {
  return { state: "observed", reason: null, forms: { gzip: 0, plain: 0, live: 1 }, malformedRows: 0, duplicateRows: 0, futureRows: 0,
    invalidTimestampRows: 0, unreadSources: 0, newestTs: null, rows: rows.map((row, i) => projectFlowRow(row, `fp-${i}`)) };
}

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

const gateRed = (pr: number, ts: string, check = "unit-tests") =>
  ({ ts, step: "fix.dispatch", task_id: `task-${pr}`, pr_number: pr, head_sha: `sha-${pr}`, ci_failures: [{ check }] });

const finding = (pr: number, ts: string, taskId: string | null, mechanism: string, criterion = 0) => ({
  ts, step: "review.finding", ...(taskId ? { task_id: taskId } : {}), pr_url: `https://github.com/${REPO}/pull/${pr}`,
  head_sha: `sha-${pr}-${criterion}`, finding_id: `finding-${pr}-${criterion}`, lineage_key: `lineage-${pr}-${criterion}`,
  criterion_index: criterion, category: "correctness", severity: "high", mechanism,
  anchor: { kind: "changed", path: "src/lib/ledger.ts", line: 40 + criterion, status: "verified" }, capture_state: "verified" });

/** The lesson for gate `unit-tests`, derived from PRs 100 and 101, implemented by W1-LESSON. */
const LESSON = { id: "W1-LESSON", origin: "ci-learning:101:unit-tests", ci_learning_prs: [100, 101] };

function snapshot(rows: Record<string, unknown>[], pulls: GithubPull[], lessonTasks: { id: string; origin?: string; ci_learning_prs?: number[] }[] = [LESSON]) {
  return buildFieldTrialsFlowSnapshot({ asOf: T(30), sources: [{ label: "core", repo: REPO, ledger: observedRead(rows) }],
    github: { version: "field-trials-github-v1", repos: { [REPO]: storeOf(pulls) } }, lessonTasks });
}

test("W1-T15383 criterion 1: a chain's recurrence window opens at the lesson task's merge", () => {
  // PR 105 opened (and went red on the lesson's gate) BEFORE the lesson's implementation merged: it sits above the
  // evidence watermark but could not have been taught by the lesson. PR 110 opened after the merge and stayed green.
  const pulls = [pull(105, T(2)), pull(107, T(3), { mergedAt: T(5), trailerTaskIds: ["W1-LESSON"] }), pull(110, T(6))];
  const held = snapshot([gateRed(105, T(4))], pulls).families.learningChain;
  assert.equal(held.chains.length, 1);
  const [chain] = held.chains;
  assert.equal(chain!.class, "ci:unit-tests");
  assert.equal(chain!.taskId, "W1-LESSON");
  assert.equal(chain!.mergedAt, T(5));
  assert.equal(chain!.mergedPr, `${REPO}#107`);
  assert.deepEqual(chain!.evidence.evidencePrs, [100, 101]);
  assert.equal(chain!.evidence.exposedPrs, 1, "only PR 110 opened after the merge");
  assert.deepEqual(chain!.evidence.recurredPrs, [], "PR 105 predates the merge and is not a recurrence");
  assert.equal(chain!.verdict, "held");

  // The same gate red on a PR opened after the merge is a recurrence, wherever its number sits.
  const recurred = snapshot([gateRed(105, T(4)), gateRed(110, T(7))], pulls).families.learningChain;
  assert.equal(recurred.chains[0]!.verdict, "recurred");
  assert.deepEqual(recurred.chains[0]!.evidence.recurredPrs, [`${REPO}#110`]);
  // A red on another gate is another class.
  assert.equal(snapshot([gateRed(110, T(7), "lint")], pulls).families.learningChain.chains[0]!.verdict, "held");
});

test("W1-T15383 criterion 2: a review finding class recurring on another task's PR is counted", () => {
  // One defect raised on two tasks' PRs in different words: case, punctuation and line numbers differ, and so does
  // every PR-scoped lineage key and criterion. The task-free class key is the same.
  const first = "The ledger write at line 41 is not awaited, so the reader races it.";
  const second = "the ledger write at line 52 is NOT awaited -- so the reader races it";
  const at = (path: string, mechanism: unknown) => reviewFindingClassKey({ category: "correctness", path, mechanism });
  assert.equal(at("src/lib/ledger.ts", first), at("src/lib/ledger.ts", second));
  assert.notEqual(at("src/lib/ledger.ts", first), at("src/lib/other.ts", first));
  assert.equal(at("src/lib/ledger.ts", 42), null);

  const pulls = [pull(201, T(2)), pull(202, T(3)), pull(203, T(4))];
  const twoTasks = snapshot([finding(201, T(2), "W1-A", first), finding(202, T(3), "W1-B", second, 1)], pulls, []).families.learningChain;
  assert.equal(twoTasks.reviewClassesSeen, 1, "positive control: the fold saw the review class");
  assert.equal(twoTasks.unlessonedRecurringReviewClasses, 1);

  // Two heads of ONE task's PR are not a recurrence across tasks.
  const oneTask = snapshot([finding(201, T(2), "W1-A", first), finding(201, T(3), "W1-A", second, 1)], pulls, []).families.learningChain;
  assert.equal(oneTask.reviewClassesSeen, 1);
  assert.equal(oneTask.unlessonedRecurringReviewClasses, 0);
  for (const secondFinding of [finding(201, T(3), "W1-B", second, 1), finding(202, T(3), null, second, 1)]) {
    assert.equal(snapshot([finding(201, T(2), "W1-A", first), secondFinding], pulls, [])
      .families.learningChain.unlessonedRecurringReviewClasses, 0);
  }

  // A filed lesson of that class removes it from the unlessoned count and becomes a chain of its own, whose window
  // opens at its merge: PR 203 opened after it and raised the class again.
  const key = at("src/lib/ledger.ts", first)!;
  const lessoned = snapshot([finding(201, T(2), "W1-A", first), finding(202, T(3), "W1-B", second, 1), finding(203, T(5), "W1-C", first)],
    [...pulls, pull(204, T(1), { mergedAt: T(3, 12), trailerTaskIds: ["W1-REVIEW-LESSON"] })],
    [{ id: "W1-REVIEW-LESSON", origin: `review-finding:${key}` }]).families.learningChain;
  assert.equal(lessoned.unlessonedRecurringReviewClasses, 0);
  assert.equal(lessoned.chains[0]!.class, `review:${key}`);
  assert.equal(lessoned.chains[0]!.evidence.exposedPrs, 1, "only PR 203 opened after the review lesson merged");
  assert.deepEqual(lessoned.chains[0]!.evidence.recurredPrs, [`${REPO}#203`]);
  assert.equal(lessoned.chains[0]!.verdict, "recurred");
});

test("W1-T15383 criterion 3: an unmerged lesson task is unmeasurable not held", () => {
  // Later PRs exist and none went red on the gate: a shard-on-main reading would call this held.
  const unmerged = [pull(105, T(2)), pull(107, T(3), { trailerTaskIds: ["W1-LESSON"] }), pull(110, T(6))];
  const chain = snapshot([], unmerged).families.learningChain.chains[0]!;
  assert.equal(chain.verdict, "unmeasurable");
  assert.equal(chain.evidence.reason, "task-not-merged");
  assert.equal(chain.mergedAt, undefined);

  // Merged, but no PR has opened since: nothing has been exposed, so nothing has held.
  const unexposed = [pull(105, T(2)), pull(107, T(3), { mergedAt: T(5), trailerTaskIds: ["W1-LESSON"] })];
  const pending = snapshot([], unexposed).families.learningChain;
  assert.equal(pending.chains[0]!.verdict, "unmeasurable");
  assert.equal(pending.chains[0]!.evidence.reason, "no-pr-opened-after-merge");
  assert.deepEqual(pending.verdicts, { held: 0, recurred: 0, unmeasurable: 1 });
});

test("W1-T15383: an origin that names no finding class is no lesson, and an unsupplied shard set is said so", () => {
  const pulls: LearningChainPull[] = [{ repo: REPO, number: 1, createdAt: T(1), mergedAt: T(2), trailerTaskIds: ["W1-X"] }];
  const report = deriveLearningChain({ rows: [], pulls, tasks: [{ id: "W1-X", origin: "operator-session#plan" }, { id: "W1-Y" }] });
  assert.deepEqual(report.chains, []);
  assert.equal(report.lessonsSupplied, true);
  assert.equal(deriveLearningChain({ rows: [], pulls }).lessonsSupplied, false);
  // The snapshot without lesson tasks still carries the family, marked unsupplied.
  const bare = buildFieldTrialsFlowSnapshot({ asOf: T(30), sources: [{ label: "core", repo: REPO, ledger: observedRead([]) }],
    github: { version: "field-trials-github-v1", repos: { [REPO]: storeOf([]) } } });
  assert.equal(bare.families.learningChain.lessonsSupplied, false);
  assert.equal(bare.families.learningChain.unlessonedRecurringReviewClasses, null);
});

test("field-trials reads filed lessons from the public plan and the saved ops catalog", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-learning-chain-"));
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
  const task = (id: string, origin: string) => `- id: ${id}\n  title: A fixture lesson\n  repo: remudero\n  type: implement\n  origin: "${origin}"\n`;
  write(join(root, "plan", "tasks.yaml"), "[]\n");
  write(join(root, "plan", "tasks.d", `${publicId}-lesson.yaml`), task(publicId, LESSON.origin));
  const pulls = [pull(107, T(3), { mergedAt: T(5), trailerTaskIds: [publicId] }), pull(110, T(6)), pull(111, T(7))];
  write(join(out, "field-trials-github-v1.json"), JSON.stringify({ version: "field-trials-github-v1", repos: { [REPO]: storeOf(pulls) } }));
  const rows = [gateRed(110, T(7)), finding(110, T(8), "W1-A", "write races read"), finding(111, T(8), "W1-B", "write races read")];
  const run = async (repoRoot = root) => {
    assert.equal(await fieldTrialsCommand(["--offline", "--source", `core=${REPO}`, "--ledger", `core=${stateDir}`, "--out-dir", out],
      buildFieldTrialsFlowSnapshot, { repoRoot, nowIso: T(30), resolveConfig: () => ({ root }),
        readLedger: async () => observedRead(rows), print: () => undefined }), 0);
    return (JSON.parse(readFileSync(join(out, "field-trials-flow-v1.json"), "utf8")) as ReturnType<typeof snapshot>).families.learningChain;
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
  const text = task(opsId, `review-finding:${key}`);
  const blob = createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
  const repositoryId = 1234;
  write(join(opsCatalogBlobCacheDir(stateDir, repositoryId), blob), text);
  write(opsCatalogLastGoodFile(stateDir, repository), JSON.stringify({ version: 1, repository, acceptedAt: Date.parse(T(9)),
    binding: { repositoryId, ref: "refs/heads/main", commit: "1".repeat(40), tasksYamlBlob: blob, shardTreeSha: "", shardBlobs: {} } }));
  const both = await run();
  assert.deepEqual(both.chains.map(({ taskId, verdict }) => [taskId, verdict]), [[publicId, "recurred"], [opsId, "unmeasurable"]]);
  assert.equal(both.unlessonedRecurringReviewClasses, 0);
});
