import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { mineSyntheticTasksFromGoldenCorpus, type GoldenCorpusItem } from "#src/lib/golden-corpus.js";
import { observePromisedFollowUps, preparePromisedReviewDecision, reviewDecisionDigest } from "#src/lib/review.js";
import * as syntheticTasks from "#src/lib/synthetic-tasks.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const SHARD = "plan/tasks.d/W1-T9100-a-fix.yaml";
const shardWith = (promise: string): string => [
  "- id: W1-T9100",
  "  title: a fix",
  "  design: |",
  "    Follow-up tasks this record files:",
  `    - ${promise}`,
  "",
].join("\n");

function mergedFixture(shardPath: string | undefined) {
  const repo = gitRepo({ kind: "synthetic-promises" });
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(repo.dir, "feature.txt"), "broken\n");
  writeFileSync(join(repo.dir, SHARD), shardWith("old promise"));
  repo.git("add", "-A");
  repo.git("commit", "-m", "base");
  writeFileSync(join(repo.dir, "feature.txt"), "fixed\n");
  writeFileSync(join(repo.dir, SHARD), shardWith("pinned promise"));
  repo.git("add", "-A");
  repo.git("commit", "-m", "feat: fix W1-T9100", "-m", "Remudero-Task: W1-T9100");
  const mergedSha = repo.git("rev-parse", "HEAD");
  const item: GoldenCorpusItem = {
    taskId: "W1-T9100", baseSha: repo.git("rev-parse", "HEAD^"), headSha: mergedSha,
    mergedAt: "2026-09-28T00:00:00.000Z", creditSource: "trailer",
    proofs: [{ claim: "the feature works", proof: "unit test: test/feature.test.ts", holdout: true }],
    ...(shardPath ? { shardPath } : {}),
    freshness: { ageDays: 1 }, heldOut: true,
  };
  const mine = (stateDir?: string) => mineSyntheticTasksFromGoldenCorpus([item], {
    repoDir: repo.dir, mainRef: "HEAD", stateDir,
    execProof: (_proof, cwd) => (readFileSync(join(cwd, "feature.txt"), "utf8").trim() === "fixed" ? "pass" : "fail"),
  });
  return { repo, mergedSha, item, mine };
}

const noShardRead = async (): Promise<string> => { throw new Error("a synthetic task must read no shard"); };

test("W1-T15069 criterion 1: a synthetic task reads its promised follow-ups from its sealed record", async () => {
  const { mine } = mergedFixture(SHARD);
  const record = mine().kept[0]!;
  const observation = await observePromisedFollowUps({
    diff: "", headSha: "0".repeat(40), task: { id: record.id, sourcePath: SHARD }, synthetic: record, runGit: noShardRead,
  });
  assert.deepEqual(observation, { state: "complete", planRecords: [],
    promised: [{ path: SHARD, text: "pinned promise", taskId: record.id }] });
});

test("W1-T15069 criterion 2: a sealed record for another task is refused, not read", async () => {
  const { mine } = mergedFixture(SHARD);
  const record = mine().kept[0]!;
  const observation = await observePromisedFollowUps({
    diff: "", headSha: "0".repeat(40), task: { id: "W1-T9999" }, synthetic: record, runGit: noShardRead,
  });
  assert.equal(observation.state, "unknown");
  const unpinned = mergedFixture(undefined).mine().kept[0]!;
  assert.equal(unpinned.promises, undefined);
  const unknown = await observePromisedFollowUps({
    diff: "", headSha: "0".repeat(40), task: { id: unpinned.id }, synthetic: unpinned, runGit: noShardRead,
  });
  assert.equal(unknown.state, "unknown");
});

test("W1-T15069 criterion 3: a sealed synthetic record pins its promises at the merged sha", () => {
  const { repo, mine } = mergedFixture(SHARD);
  writeFileSync(join(repo.dir, SHARD), shardWith("edited later"));
  repo.git("add", "-A");
  repo.git("commit", "-m", "plan: later shard edit");
  const record = mine().kept[0]!;
  assert.deepEqual(record.promises, [{ path: SHARD, text: "pinned promise" }]);
  assert.ok(Object.isFrozen(record.promises));
  // a shard unreadable at the merged sha is unknown, not an empty list
  const missing = mergedFixture("plan/tasks.d/W1-T0000-absent.yaml").mine().kept[0]!;
  assert.equal(missing.promises, undefined);
});

const HARVEST_CLAIM = "promised follow-ups reported for harvest";

/** The production review entry over one repo: prepare the decision, then judge it with its proofs passing. */
async function reviewAtEntry(
  repoDir: string,
  args: Pick<Parameters<typeof preparePromisedReviewDecision>[0], "headCheckoutDir" | "task" | "synthetic">,
  headSha: string,
) {
  const ledgerPath = join(repoDir, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const input = { headSha, diff: "", report: "a real change", implementationReport: "",
    acceptance: [{ claim: "a real change", proof: "grep: fixed in feature.txt" }] };
  const prepared = await preparePromisedReviewDecision({ ...args, input, ledgerPath, prUrl: "https://github.com/o/r/pull/7" });
  const verdict = await prepared.judge({ diff: "", report: input.report, execProof: () => "pass" });
  return { input, prepared, verdict };
}

test("W1-T16575 criterion 1: a sealed synthetic record reaches the production review entry and reads no shard", async () => {
  const { repo, mine } = mergedFixture(SHARD);
  const record = mine().kept[0]!;
  // No checkout exists here, so any shard read would fail and leave the observation unknown.
  const { input, prepared, verdict } = await reviewAtEntry(repo.dir, {
    headCheckoutDir: join(repo.dir, "no-checkout"), task: { id: record.id, sourcePath: SHARD }, synthetic: record,
  }, record.mainSha);
  assert.equal(prepared.decisionDigest, reviewDecisionDigest({ ...input, promisedFollowUpObservation: {
    state: "complete", planRecords: [], promised: [{ path: SHARD, text: "pinned promise", taskId: record.id }] } }));
  const unmet = verdict.criteria.find(c => c.claim === HARVEST_CLAIM);
  assert.equal(unmet?.met, false);
  assert.match(unmet?.reason ?? "", /pinned promise/);
});

test("W1-T16575 criterion 2: a task without a sealed record still reads its origin main shard", async () => {
  const { repo } = mergedFixture(SHARD);
  writeFileSync(join(repo.dir, SHARD), shardWith("main promise\n    - filed promise"));
  writeFileSync(join(repo.dir, "plan", "tasks.d", "W1-T9101-filing.yaml"),
    "- id: W1-T9101\n  title: filed promise\n  plan_refs: [W1-T9100]\n");
  repo.git("add", "-A");
  repo.git("commit", "-m", "plan: main promises");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo.dir, SHARD), shardWith("head promise"));
  repo.git("add", "-A");
  repo.git("commit", "-m", "PR head");
  const { verdict } = await reviewAtEntry(repo.dir, {
    headCheckoutDir: repo.dir, task: { id: "W1-T9100", sourcePath: SHARD },
  }, repo.git("rev-parse", "HEAD"));
  const reason = verdict.criteria.find(c => c.claim === HARVEST_CLAIM)?.reason ?? "";
  assert.match(reason, /main promise/);
  assert.doesNotMatch(reason, /head promise|filed promise/);
});

test("W1-T16575 criterion 3: a sealed record for another task is refused at the production review entry", async () => {
  const { repo, mine } = mergedFixture(SHARD);
  const record = mine().kept[0]!;
  const taskId = `synthetic-W1-T9999-${record.mainSha.slice(0, 12)}`;
  const { input, prepared, verdict } = await reviewAtEntry(repo.dir, {
    headCheckoutDir: join(repo.dir, "no-checkout"), task: { id: taskId, sourcePath: SHARD }, synthetic: record,
  }, record.mainSha);
  const reason = `sealed synthetic record ${record.id} is not task ${taskId}`;
  assert.equal(prepared.decisionDigest, reviewDecisionDigest({ ...input,
    promisedFollowUpObservation: { state: "unknown", reason } }));
  assert.equal(verdict.state, "pending");
  assert.equal(verdict.cannotEvaluate, true);
  assert.ok(verdict.summary.includes(reason), verdict.summary);
});

test("a plan task review digest is unchanged when no synthetic record is supplied", async () => {
  const { repo, mine } = mergedFixture(SHARD);
  const synthetic = mine().kept[0]!;
  repo.git("update-ref", "refs/remotes/origin/main", synthetic.mainSha);
  const args = { headCheckoutDir: repo.dir, task: { id: synthetic.sourceTaskId, sourcePath: SHARD } };
  const ordinary = await reviewAtEntry(repo.dir, args, synthetic.mainSha);
  const supplied = await reviewAtEntry(repo.dir, { ...args, synthetic }, synthetic.mainSha);
  assert.equal(supplied.prepared.decisionDigest, ordinary.prepared.decisionDigest);
  assert.match(supplied.verdict.criteria.find(c => c.claim === HARVEST_CLAIM)!.reason, /pinned promise/);
});

test("a synthetic task with no sealed record is observed unknown, never complete", async () => {
  const { repo, mine } = mergedFixture(SHARD);
  const { id, mainSha } = mine().kept[0]!;
  const { input, prepared, verdict } = await reviewAtEntry(repo.dir, { task: { id } }, mainSha);
  const reason = `no readable sealed synthetic record for ${id}`;
  assert.equal(prepared.decisionDigest, reviewDecisionDigest({ ...input,
    promisedFollowUpObservation: { state: "unknown", reason } }));
  assert.equal(verdict.state, "pending");
  assert.equal(verdict.cannotEvaluate, true);
  const harvest = verdict.criteria.find(c => c.claim === HARVEST_CLAIM);
  assert.equal(harvest?.proof_exec, "cannot_evaluate");
  assert.equal(harvest.reason, reason);
});

test("a supplied sealed record is the promise source of preparePromisedReviewDecision", async t => {
  const { repo, mine } = mergedFixture(SHARD);
  const ledger = writeLedger([], { scope: t });
  const record = mine(ledger.dir).kept[0]!;
  const unexpected = () => { throw new Error("unexpected review host call"); };
  const host: ReviewCommandHost = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: unexpected, attributeWorkerStreamEvent: unexpected, ledgeredNonDispatchSpawn: unexpected,
    lintPlanForReview: unexpected, liveWorkerRunIds: new Set(), materializeReviewWorktree: unexpected,
    readHeadShaRest: () => record.mainSha, readMainPlanTreeSha: unexpected, realDeps: unexpected,
    reviewPostedDescription: unexpected, reviewWorkerLockId: unexpected, reviewerClockBoundMs: unexpected,
    reviewSubjectGit: unexpected,
  };
  const review = () => runReview(host, {
    owner: "o", repo: "r", prUrl: "https://github.com/o/r/pull/7", shadow: true, spawnReviewer: false,
    diffSource: { api: () => "", local: unexpected },
    task: { id: record.id }, report: "a real change", prCreatedAt: "2026-09-28T00:00:00.000Z",
    settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir } as never,
    ledgerPath: ledger.path, runId: "synthetic-promise-review", runtimeImageSha: null,
    log: () => {}, say: () => {}, account: worker => worker, onPhase: () => {}, readReviewReuseFacts: () => undefined,
  });
  const reviewed = await review();
  const found = reviewed.criteria.find(c => c.claim === HARVEST_CLAIM);
  assert.equal(found?.proof_exec, "not_executable");
  assert.match(found.reason, /unreported promised follow-ups.*pinned promise/);

  const store = join(ledger.dir, "synthetic-records.json");
  writeFileSync(store, "[]");
  const absent = await review();
  assert.equal(absent.state, "pending");
  assert.ok(absent.reviewDecisionDigest);
  assert.notEqual(absent.reviewDecisionDigest, reviewed.reviewDecisionDigest);
  assert.equal(absent.criteria.find(c => c.claim === HARVEST_CLAIM)?.reason,
    `no readable sealed synthetic record for ${record.id}`);

  writeFileSync(store, "[torn");
  const unreadable = await review();
  assert.equal(unreadable.state, "pending");
  assert.equal(unreadable.reviewDecisionDigest, absent.reviewDecisionDigest);
  const unknown = unreadable.criteria.find(c => c.claim === HARVEST_CLAIM);
  assert.equal(unknown?.proof_exec, "cannot_evaluate");
  assert.ok(unknown.reason.includes(record.id), unknown.reason);
});

test("mining with a state dir keeps the same records as mining without one", () => {
  for (const shardPath of [SHARD, undefined]) {
    const { repo, item, mine } = mergedFixture(shardPath);
    item.prUrl = "https://github.com/example/repo/pull/1";
    item.spec = { type: "src-fix", verify: "auto", files: ["feature.txt"] };
    const stateDir = join(repo.dir, "state", "nested");
    const memory = mine();
    assert.equal(memory.kept.length, 1);
    assert.equal(existsSync(stateDir), false);
    const persisted = mine(stateDir);
    assert.deepEqual(persisted, memory);
    assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "synthetic-records.json"), "utf8")), memory.kept);
    assert.ok(Object.isFrozen(persisted.kept[0]));
  }
});

test("a torn synthetic record store reads as unreadable, never as an empty record", () => {
  const { repo, mine } = mergedFixture(SHARD);
  const stateDir = join(repo.dir, "state");
  const record = mine(stateDir).kept[0]!;
  const path = join(stateDir, "synthetic-records.json");
  const malformed = [
    "", "[", "null", "{}", JSON.stringify([null]), JSON.stringify([42]),
    JSON.stringify([{ ...record, sealed: false }]),
    JSON.stringify([{ ...record, dispatchable: true }]),
    JSON.stringify([{ ...record, id: 42 }]),
    JSON.stringify([{ ...record, sourceTaskId: null }]),
    JSON.stringify([{ ...record, mainSha: null }]),
    JSON.stringify([{ ...record, mergedSha: null }]),
    JSON.stringify([{ ...record, reversePatch: null }]),
    JSON.stringify([{ ...record, grading: null }]),
    JSON.stringify([{ ...record, grading: { main: "fail", candidate: "fail" } }]),
    JSON.stringify([{ ...record, grading: { main: "pass", candidate: "pass" } }]),
    JSON.stringify([{ ...record, proofs: null }]),
    JSON.stringify([{ ...record, proofs: [null] }]),
    JSON.stringify([{ ...record, proofs: [{ claim: 42, proof: "test", holdout: true }] }]),
    JSON.stringify([{ ...record, proofs: [{ claim: "claim", proof: 42, holdout: true }] }]),
    JSON.stringify([{ ...record, proofs: [{ claim: "claim", proof: "test", holdout: "yes" }] }]),
    JSON.stringify([{ ...record, sourcePrUrl: 42 }]),
    JSON.stringify([{ ...record, spec: null }]),
    JSON.stringify([{ ...record, spec: { type: 42, verify: "auto", files: [] } }]),
    JSON.stringify([{ ...record, spec: { type: "src-fix", verify: 42, files: [] } }]),
    JSON.stringify([{ ...record, spec: { type: "src-fix", verify: "auto", files: null } }]),
    JSON.stringify([{ ...record, spec: { type: "src-fix", verify: "auto", files: [42] } }]),
    JSON.stringify([{ ...record, promises: null }]),
    JSON.stringify([{ ...record, promises: {} }]),
    JSON.stringify([{ ...record, promises: [null] }]),
    JSON.stringify([{ ...record, promises: [{ path: SHARD }] }]),
    JSON.stringify([{ ...record, promises: [{ path: 42, text: "promise" }] }]),
    JSON.stringify([{ ...record, promises: [{ path: SHARD, text: 42 }] }]),
    JSON.stringify([record, { ...record, id: "another-id", promises: "broken" }]),
    JSON.stringify([record, record]),
  ];
  for (const raw of malformed) {
    writeFileSync(path, raw);
    for (const id of [record.id, "missing-id"]) {
      const result = syntheticTasks.readSyntheticRecord(stateDir, id);
      assert.equal(result.state, "unreadable", raw);
      if (result.state === "unreadable") assert.ok(result.reason.length > 0);
    }
  }
  const raw = "[torn";
  writeFileSync(path, raw);
  assert.throws(() => mine(stateDir), /synthetic record store/i);
  assert.equal(readFileSync(path, "utf8"), raw, "mining must preserve an unreadable store");
  const failedRead = syntheticTasks.readSyntheticRecord(repo.dir, record.id);
  assert.deepEqual(failedRead, { state: "absent" });
  mkdirSync(join(repo.dir, "synthetic-records.json"));
  const directory = syntheticTasks.readSyntheticRecord(repo.dir, record.id);
  assert.equal(directory.state, "unreadable");
  if (directory.state === "unreadable") assert.match(directory.reason, /EISDIR/);
});

test("a mined synthetic record persists and reads back sealed with its promises", async () => {
  const { repo, mine } = mergedFixture(SHARD);
  const stateDir = join(repo.dir, "state");
  assert.deepEqual(syntheticTasks.readSyntheticRecord(stateDir, "missing-id"), { state: "absent" });
  const record = mine(stateDir).kept[0]!;
  writeFileSync(join(repo.dir, SHARD), shardWith("edited after mining"));
  const result = syntheticTasks.readSyntheticRecord(stateDir, record.id);
  assert.equal(result.state, "found");
  if (result.state !== "found") assert.fail("the persisted record must be readable");
  assert.deepEqual(result.record, record);
  assert.equal(result.record.sealed, true);
  assert.equal(result.record.dispatchable, false);
  assert.deepEqual(result.record.promises, [{ path: SHARD, text: "pinned promise" }]);
  const observation = await observePromisedFollowUps({
    diff: "", headSha: record.mainSha, task: { id: record.id }, synthetic: result.record, runGit: noShardRead,
  });
  assert.equal(observation.state, "complete");
  assert.deepEqual(observation.promised, [{ path: SHARD, text: "pinned promise", taskId: record.id }]);
  assert.deepEqual(syntheticTasks.readSyntheticRecord(stateDir, "another-id"), { state: "absent" });
  assert.deepEqual(readdirSync(stateDir), ["synthetic-records.json"]);
  const emptyDir = join(repo.dir, "empty-state");
  const emptyReport = mineSyntheticTasksFromGoldenCorpus([], { repoDir: repo.dir, mainRef: "HEAD", stateDir: emptyDir });
  assert.deepEqual(emptyReport.kept, []);
  assert.equal(readFileSync(join(emptyDir, "synthetic-records.json"), "utf8").trim(), "[]");
  assert.deepEqual(syntheticTasks.readSyntheticRecord(emptyDir, record.id), { state: "absent" });
});

test("re-mining one synthetic id replaces only that entry", () => {
  const { repo, item, mine } = mergedFixture(SHARD);
  const stateDir = join(repo.dir, "state");
  const first = mine(stateDir).kept[0]!;
  item.taskId = "W1-T0001";
  item.shardPath = undefined;
  const other = mine(stateDir).kept[0]!;
  assert.notEqual(other.id, first.id);
  assert.equal(other.promises, undefined);
  item.taskId = first.sourceTaskId;
  item.shardPath = SHARD;
  item.proofs = [{ ...item.proofs[0]!, claim: "updated grading claim" }];
  const replacement = mine(stateDir).kept[0]!;
  assert.equal(replacement.id, first.id);
  assert.notDeepEqual(replacement.proofs, first.proofs);
  const records = JSON.parse(readFileSync(join(stateDir, "synthetic-records.json"), "utf8"));
  assert.deepEqual(records, [other, replacement]);
  assert.deepEqual(syntheticTasks.readSyntheticRecord(stateDir, first.id), { state: "found", record: replacement });
  assert.deepEqual(syntheticTasks.readSyntheticRecord(stateDir, other.id), { state: "found", record: other });
  mineSyntheticTasksFromGoldenCorpus([], { repoDir: repo.dir, mainRef: "HEAD", stateDir });
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "synthetic-records.json"), "utf8")), records);
  const unknown = syntheticTasks.readSyntheticRecord(stateDir, other.id);
  if (unknown.state !== "found") assert.fail("an unpinned record still reads back sealed");
  assert.equal(unknown.record.promises, undefined);
  item.taskId = "W1-T0002";
  item.shardPath = SHARD;
  const empty = mine(stateDir).kept[0]!;
  assert.deepEqual(empty.promises, []);
  assert.deepEqual(syntheticTasks.readSyntheticRecord(stateDir, empty.id), { state: "found", record: empty });
});
