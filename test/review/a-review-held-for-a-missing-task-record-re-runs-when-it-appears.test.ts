import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { loadedReviewerCodeSha } from "#src/lib/reviewer-health.js";
import { readLedgerLines } from "#src/lib/status.js";
import { deriveDisposition } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TASK = "W1-T15923";
const MISSING = "head-task-metadata-unavailable";
const OTHER = "semantic-setup-unavailable";
const RECOVERED = "review.task_metadata_recovered";
const OWNER = "example";
const REPO = "other-remudero";
const HEAD = "7".repeat(40);
const URL = `https://github.com/${OWNER}/${REPO}/pull/42`;
const BODY = `Remudero-Task: ${TASK}`;
const CHECKOUT_CODE = loadedReviewerCodeSha();
const DIGEST = reviewInputDigest(HEAD, BODY);
const PR = {
  number: 42, url: URL, headRefName: `run-${TASK}-1`, headRefOid: HEAD, body: BODY,
  updatedAt: new Date().toISOString(), autoMergeRequest: null,
  statusCheckRollup: [{ name: "ci-gate", status: "COMPLETED", conclusion: "SUCCESS" }],
};
const INPUT = {
  run_id: "review-recovery-fixture", task_id: TASK, head_sha: HEAD,
  review_input_digest: DIGEST, reviewer_code_sha: CHECKOUT_CODE,
};
const KEY = { ...INPUT, pr_url: URL };
const RECOVERY_KEY = { ...INPUT, repository: `${OWNER}/${REPO}`, pr_number: PR.number };

type ReadHold = NonNullable<NonNullable<Parameters<typeof buildOpenPrViewsAsync>[3]>["readReviewTaskHold"]>;
type Hold = Awaited<ReturnType<ReadHold>>;
type Pull = NonNullable<NonNullable<Parameters<typeof buildOpenPrViewsAsync>[3]>["openPrRows"]>[number];

function setup(ledgerPath: string, reason = MISSING): void {
  appendLedger(ledgerPath, { ...KEY, step: "review.semantic_setup_refused", reason });
  appendLedger(ledgerPath, { ...KEY, step: "review.semantic_setup_refused", reason });
}

async function readView(ledgerPath: string, readReviewTaskHold?: ReadHold, pull: Pull = PR) {
  const [view] = await buildOpenPrViewsAsync(OWNER, REPO, ledgerPath, {
    openPrRows: [pull], fetchAsync: async (args) => {
      const endpoint = args[1];
      if (endpoint?.includes("/files")) return [{ filename: "src/example.ts" }];
      if (endpoint?.endsWith("/pulls/42")) return { mergeable: true, mergeable_state: "clean" };
      return [];
    },
    requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [],
    readMainPlan: () => ({ tasks: [], byId: new Map() }), readReviewTaskHold,
  });
  assert.ok(view);
  return view;
}

function recoveryRows(ledgerPath: string) {
  return readLedgerLines(ledgerPath).filter((row) => row.step === RECOVERED);
}

test("a setup refusal for a missing task record stops holding once the record reads", async (t) => {
  const ledgerPath = join(ownedFixtureDir(t, "review-task-recovery").dir, "ledger.ndjson");
  setup(ledgerPath);
  let outcome: Hold = { outcome: "unread", taskId: TASK, reason: "no record" };
  const reader: ReadHold = async (taskId, sources) => {
    assert.equal(taskId, TASK);
    assert.deepEqual(sources.repository, { owner: OWNER, repo: REPO });
    assert.equal(sources.headRefName, PR.headRefName);
    return outcome;
  };
  const heldPull = {
    ...PR,
    updatedAt: new Date(Date.now() - 65 * 60_000).toISOString(),
    statusCheckRollup: [...PR.statusCheckRollup, {
      context: "remudero-review", state: "PENDING",
      description: "remudero-review: pending — held: the named task's dispatch_hold is unreadable",
    }],
  };
  const missing = await readView(ledgerPath, reader, heldPull);
  assert.equal(missing.reviewState, "pending");
  assert.equal(missing.reviewSetupRefused?.reason, MISSING);
  assert.equal(deriveDisposition(missing).disposition, "blocked-ambiguous");

  outcome = { outcome: "held", taskId: TASK };
  assert.equal((await readView(ledgerPath, reader)).reviewSetupRefused?.reason, MISSING);
  assert.equal(recoveryRows(ledgerPath).length, 0);

  outcome = { outcome: "clear" };
  const reread = await readView(ledgerPath, reader, heldPull);
  assert.equal(reread.reviewState, "pending", "the producer preserves the hosted status");
  assert.equal(reread.reviewSetupRefused, undefined);
  assert.equal(deriveDisposition(reread).disposition, "post-review");
  const [record] = recoveryRows(ledgerPath);
  assert.equal(record?.repository, `${OWNER}/${REPO}`);
  assert.equal(record?.pr_number, PR.number);
  assert.equal(record?.head_sha, HEAD);
  assert.equal(record?.review_input_digest, DIGEST);
  assert.equal(record?.reviewer_code_sha, CHECKOUT_CODE);
  assert.equal(record?.task_id, TASK);

  appendLedger(ledgerPath, { ...KEY, step: "test.recovery_noise", detail: "x".repeat(16_384) });
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 8192, smoothingWindowMs: 0 }).rotated, true);
  assert.equal((await readView(ledgerPath, reader)).reviewSetupRefused, undefined);
  assert.equal(recoveryRows(ledgerPath).length, 1, "repeat reads do not grant a second retry");

  outcome = { outcome: "unread", taskId: TASK, reason: "snapshot refused" };
  assert.equal((await readView(ledgerPath, reader)).reviewSetupRefused?.reason, MISSING);
  outcome = { outcome: "clear" };
  appendLedger(ledgerPath, { ...KEY, step: "review.semantic_setup_refused", reason: MISSING });
  appendLedger(ledgerPath, { ...RECOVERY_KEY, step: RECOVERED, reason: "a stale concurrent observation completed" });
  assert.equal((await readView(ledgerPath, reader)).reviewSetupRefused?.count, 3, "one refused recovery closes the exception");
});

test("a setup refusal with another reason still holds after the task record reads", async (t) => {
  const ledgerPath = join(ownedFixtureDir(t, "review-task-recovery-other").dir, "ledger.ndjson");
  setup(ledgerPath, OTHER);
  let reads = 0;
  const clear: ReadHold = async () => {
    reads++;
    return { outcome: "clear" };
  };
  assert.equal((await readView(ledgerPath, clear)).reviewSetupRefused?.reason, OTHER);
  assert.equal(reads, 0, "unrelated refusals do not require a catalog read");

  setup(ledgerPath);
  appendLedger(ledgerPath, { ...KEY, step: "review.semantic_setup_refused", reason: MISSING });
  const view = await readView(ledgerPath, clear);
  assert.equal(view.reviewSetupRefused?.reason, OTHER);
  assert.equal(deriveDisposition(view).disposition, "blocked-ambiguous");
  assert.equal(recoveryRows(ledgerPath).length, 1);
});

test("a recovery observation from another review input cannot clear the hold", async (t) => {
  const ledgerPath = join(ownedFixtureDir(t, "review-task-recovery-unrelated").dir, "ledger.ndjson");
  setup(ledgerPath);
  for (const differentInput of [
    { repository: `other/${REPO}` }, { pr_number: PR.number + 1 },
    { head_sha: "8".repeat(40) }, { review_input_digest: "v2:alternate" },
    { reviewer_code_sha: "9".repeat(40) }, { task_id: "W1-T1" },
  ]) {
    appendLedger(ledgerPath, { ...RECOVERY_KEY, ...differentInput, step: RECOVERED, reason: "an unrelated observation" });
  }
  const view = await readView(ledgerPath, async () => ({ outcome: "clear" }));
  assert.equal(view.reviewSetupRefused, undefined);
  assert.equal(recoveryRows(ledgerPath).filter((row) =>
    row.repository === `${OWNER}/${REPO}` && row.pr_number === PR.number &&
    row.head_sha === HEAD && row.review_input_digest === DIGEST &&
    row.reviewer_code_sha === CHECKOUT_CODE && row.task_id === TASK).length, 1);
});

test("the view keeps a refusal whose URL disagrees with the repository or PR number", async (t) => {
  const ledgerPath = join(ownedFixtureDir(t, "review-task-recovery-subject").dir, "ledger.ndjson");
  const invalidSubjects = [
    `https://github.com/other/${REPO}/pull/${PR.number}`,
    `https://github.com/${OWNER}/${REPO}/pull/${PR.number + 1}`,
    `https://github.com/${OWNER}/${REPO}`,
  ];
  let reads = 0;
  const reader: ReadHold = async () => {
    reads++;
    return { outcome: "clear" };
  };
  for (const url of invalidSubjects) {
    const refusal = { ...KEY, pr_url: url, step: "review.semantic_setup_refused", reason: MISSING };
    appendLedger(ledgerPath, refusal);
    appendLedger(ledgerPath, refusal);
    const view = await readView(ledgerPath, reader, { ...PR, url });
    assert.equal(view.reviewSetupRefused?.reason, MISSING);
  }
  assert.equal(reads, 0);
  assert.equal(recoveryRows(ledgerPath).length, 0);
});

test("a recovery observer that throws leaves the exact setup hold in place", async (t) => {
  const ledgerPath = join(ownedFixtureDir(t, "review-task-recovery-error").dir, "ledger.ndjson");
  setup(ledgerPath);
  const failure: ReadHold = async () => { throw new Error("catalog connection unavailable"); };
  assert.equal((await readView(ledgerPath, failure)).reviewSetupRefused?.reason, MISSING);
  assert.equal(recoveryRows(ledgerPath).length, 0);
});

test("the production view reads the task record and hold from the target origin/main", async (t) => {
  const checkout = gitRepo({ scope: t });
  const ledgerPath = join(ownedFixtureDir(t, "review-task-recovery-checkout").dir, "state", "ledger.ndjson");
  const stateDir = dirname(ledgerPath);
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, "daemon-target.json"), JSON.stringify({ owner: OWNER, repo: REPO, checkoutRoot: checkout.dir }));
  setup(ledgerPath);

  mkdirSync(join(checkout.dir, "plan"));
  const planAtMain = (hold: boolean) => {
    writeFileSync(join(checkout.dir, "plan", "tasks.yaml"), `- id: ${TASK}
  title: task record
  repo: ${REPO}
  type: implement
  files: [src/example.ts]
  depends_on: []
  status: queued
  dispatch_hold: ${hold}
`);
    checkout.git("add", "plan/tasks.yaml");
    checkout.git("commit", "-m", "update task record");
    checkout.git("update-ref", "refs/remotes/origin/main", "HEAD");
  };
  planAtMain(true);
  assert.equal((await readView(ledgerPath)).reviewSetupRefused?.reason, MISSING);
  planAtMain(false);
  assert.equal((await readView(ledgerPath)).reviewSetupRefused, undefined);
  assert.equal(recoveryRows(ledgerPath).length, 1);
});
