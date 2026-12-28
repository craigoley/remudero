import assert from "node:assert/strict";
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { PROOF_REUSE_SHADOW_STEP, runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { ledgerColdIndexPath } from "#src/lib/ledger-cold-index.js";
import { appendLedger } from "#src/lib/ledger.js";
import { installLedgerRotationReadSink, type LedgerRotationReads } from "#src/lib/ledger-union.js";
import { isReusableOutcome, proofReuseAuditShare } from "#src/lib/proof-reuse-audit.js";
import { setProofSandboxForTests } from "#src/lib/review.js";
// @ts-expect-error the hosted gate is a plain .mjs module.
import * as gate from "#scripts/proof-discrimination-gate.mjs";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger, type LedgerRotationFixture } from "#test/helpers/ledger-fixture.js";

const agreement = { agree: true };
const disagreement = { agree: false };

const owner = "acme", repo = "audit";
const prUrl = `https://github.com/${owner}/${repo}/pull/1`;
const passProof = "grep: present marker in marker.txt";
const failProof = "grep: absent marker in marker.txt";
const acceptance = [{ claim: "marker exists", proof: passProof }, { claim: "marker is absent", proof: failProof }];
const body = `## Acceptance\n${acceptance.map(c => `- claim: ${c.claim}\n  proof: ${c.proof}`).join("\n")}\n`;
const diff = "diff --git a/marker.txt b/marker.txt\n--- /dev/null\n+++ b/marker.txt\n@@ -0,0 +1 @@\n+present marker\n";
const unexpected = () => { throw new Error("unexpected review dependency"); };

function reviewFixture(t: TestContext, rotations?: LedgerRotationFixture[]) {
  setProofSandboxForTests({ mode: "unsandboxed", reason: "disposable proof fixture" });
  t.after(() => setProofSandboxForTests());
  const checkout = gitRepo({ scope: t, kind: "shadow-audit-share" });
  writeFileSync(join(checkout.dir, "marker.txt"), "present marker\n");
  checkout.git("add", "marker.txt");
  checkout.git("commit", "-qm", "proof inputs");
  const headSha = checkout.git("rev-parse", "HEAD");
  const ledger = writeLedger([], { scope: t, rotations });
  const host: ReviewCommandHost = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: value => typeof value === "string" ? value : undefined,
    attributeWorkerStreamEvent: event => event, ledgeredNonDispatchSpawn: unexpected,
    lintPlanForReview: unexpected, liveWorkerRunIds: new Set(), materializeReviewWorktree: unexpected,
    readHeadShaRest: () => headSha, readMainPlanTreeSha: unexpected,
    realDeps: () => ({ reviewWorktree: { fetch: () => {} } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
    reviewPostedDescription: verdict => verdict.summary, reviewWorkerLockId: runId => runId,
    reviewerClockBoundMs: () => 60_000, reviewSubjectGit: unexpected,
  };
  const run = { id: 77, head_sha: headSha, path: gate.PROOF_DISCRIMINATION_WORKFLOW, conclusion: "success", event: "pull_request" };
  const job = { id: 88, run_id: run.id, head_sha: headSha, name: gate.PROOF_DISCRIMINATION_JOB, conclusion: "success" };
  const review = async (options: { eligible?: boolean; hostedPassVerdict?: "fail" | "pass"; hostedFailVerdict?: "fail" | "pass" } = {}) => {
    const passVerdict = options.hostedPassVerdict ?? "pass";
    const failVerdict = options.hostedFailVerdict ?? "fail";
    const record = gate.resultLine({ format: gate.RESULT_FORMAT, head_sha: headSha, proof_sandbox: "bwrap", body_digest: gate.bodyDigest(body),
      ...gate.executorDigestsAt(checkout.dir), proofs: [
        { proof: passProof, verdict: passVerdict, head: passVerdict, base: "no-match" },
        { proof: failProof, verdict: failVerdict, head: failVerdict, base: "no-match" },
      ] });
    let row: Record<string, unknown> | undefined;
    const result = await withGhShim([
      { when: "pr diff", stdout: diff },
      { when: "actions/workflows/proof-discrimination-gate.yml/runs", stdout: JSON.stringify({ workflow_runs: options.eligible === false ? [] : [run] }) },
      { when: "actions/runs/77/jobs", stdout: JSON.stringify({ jobs: [job] }) },
      { when: "actions/jobs/88/logs", stdout: record },
      { when: "api", stdout: "{}" },
    ], () => runReview(host, { owner, repo, prUrl, task: { id: "W1-T15543", acceptance, files: ["marker.txt"] }, report: body,
      settingsFile: join(checkout.dir, "settings.json"), config: { root: checkout.dir } as never, headCheckoutDir: checkout.dir,
      ledgerPath: ledger.path, runId: "shadow-audit-share", log: (step, extra = {}) => {
        if (step === PROOF_REUSE_SHADOW_STEP) {
          row = extra;
          appendLedger(ledger.path, { run_id: "shadow-audit-share", task_id: "W1-T15543", step, ...extra });
        }
      }, say: () => {}, account: result => result, shadow: true, spawnReviewer: false,
      readReviewReuseFacts: () => undefined, runtimeImageSha: null }));
    assert.ok(row);
    return { result, row };
  };
  return { review, ledger };
}

test("an empty agreement history audits every proof", async t => {
  assert.equal(proofReuseAuditShare([]), 1);
  const { row } = await reviewFixture(t).review({ hostedPassVerdict: "fail" });
  assert.equal(row.eligible, true);
  assert.equal(row.recorded_audit_share, 1);
});

test("one disagreement returns the audit share to every proof", async t => {
  assert.equal(proofReuseAuditShare([agreement, agreement, disagreement]), 1);
  assert.equal(proofReuseAuditShare([agreement, disagreement, agreement]), 1 / 2);
  const { review } = reviewFixture(t);
  await review();
  assert.equal((await review({ hostedFailVerdict: "pass" })).row.recorded_audit_share, 1 / 3);
  assert.equal((await review()).row.recorded_audit_share, 1);
  assert.equal((await review()).row.recorded_audit_share, 1 / 3);
});

test("consecutive agreements lower the audit share to the floor and no further", () => {
  const history = Array.from({ length: 20 }, () => agreement);
  for (let count = 1; count < 9; count++) {
    assert.equal(proofReuseAuditShare(history.slice(0, count)), 1 / (1 + count));
  }
  assert.equal(proofReuseAuditShare(history.slice(0, 9)), 0.1);
  assert.equal(proofReuseAuditShare(history), 0.1);
});

test("a hosted fail is never reusable, even when the host agrees", async t => {
  assert.equal(isReusableOutcome("fail", true), false);
  assert.equal(isReusableOutcome("pass", false), false);
  assert.equal(isReusableOutcome("pass", undefined), false);
  const { row } = await reviewFixture(t).review();
  const proofs = row.proofs as Array<{ hosted: string; agree: boolean }>;
  assert.deepEqual(proofs.map(proof => [proof.hosted, proof.agree]), [["pass", true], ["fail", true]]);
  assert.deepEqual(row.proof_reusability, [true, false]);
});

test("each eligible shadow row carries the audit share of the rows before it", async t => {
  const shadowRow = (ts: string, proofs: Array<{ agree?: boolean }>) => ({ ts, step: PROOF_REUSE_SHADOW_STEP, eligible: true, proofs });
  const { review } = reviewFixture(t, [
    { at: "2026-01-03T00:00:00.000Z", rows: [shadowRow("2026-01-02T00:00:00.000Z", [agreement, {}])] },
    { at: "2026-01-04T00:00:00.000Z", gz: true, rows: [shadowRow("2026-01-01T00:00:00.000Z", [disagreement])] },
  ]);
  assert.equal((await review()).row.recorded_audit_share, 1 / 2);
  assert.equal((await review()).row.recorded_audit_share, 1 / 4);
});

test("an ineligible shadow row adds no agreement to the audit share", async t => {
  const { review } = reviewFixture(t);
  await review();
  const { row } = await review({ eligible: false });
  assert.equal(row.eligible, false);
  assert.equal(Object.hasOwn(row, "audit_share"), false);
  assert.equal(Object.hasOwn(row, "recorded_audit_share"), false);
  assert.equal(Object.hasOwn(row, "proof_reusability"), false);
  assert.equal(Object.hasOwn(row, "proofs"), false);
  assert.equal((await review()).row.recorded_audit_share, 1 / 3);
});

test("a cold archive makes the recorded audit share return to one", async t => {
  const { review, ledger } = reviewFixture(t);
  await review();
  assert.equal((await review()).row.recorded_audit_share, 1 / 3);

  const indexPath = ledgerColdIndexPath(ledger.dir);
  mkdirSync(dirname(indexPath), { recursive: true });
  writeFileSync(indexPath, JSON.stringify({
    archive: "ledger.2026-01-01T00-00-00-000Z.ndjson.gz",
    last_ts: "2026-01-01T00:00:00.000Z",
  }) + "\n");

  assert.equal((await review()).row.recorded_audit_share, 1);
});

test("an unreadable archive makes the recorded audit share return to one", async t => {
  const { review, ledger } = reviewFixture(t);
  await review();
  assert.equal((await review()).row.recorded_audit_share, 1 / 3);

  writeFileSync(join(ledger.dir, "ledger.2026-01-01T00-00-00-000Z.ndjson.gz"), "not a gzip archive");

  const { row } = await review();
  assert.equal(row.eligible, true);
  assert.equal(row.recorded_audit_share, 1);
});

test("the audit share changes no verdict byte and no proof execution", async t => {
  const { review } = reviewFixture(t);
  const first = await review();
  const second = await review();
  assert.equal(first.row.recorded_audit_share, 1);
  assert.equal(second.row.recorded_audit_share, 1 / 3);
  assert.equal(first.row.audit_share, 1);
  assert.equal(second.row.audit_share, 1);
  const verdictBytes = (value: unknown) => JSON.stringify(value, (key, field) => key === "durationMs" ? undefined : field);
  assert.equal(verdictBytes(first.result), verdictBytes(second.result));
  assert.equal(first.result.proofUniqueRuns, 2);
  assert.equal(second.result.proofUniqueRuns, 2);
});

const historyRow = (ts: string, proofs: Array<{ agree?: boolean }>) => ({ ts, step: PROOF_REUSE_SHADOW_STEP, eligible: true, proofs });
const historyArchives: LedgerRotationFixture[] = [
  { at: "2026-01-03T00:00:00.000Z", gz: true, rows: [historyRow("2026-01-02T00:00:00.000Z", [agreement, {}])] },
  { at: "2026-01-04T00:00:00.000Z", gz: true, rows: [historyRow("2026-01-01T00:00:00.000Z", [disagreement])] },
];

function moveArchive(from: string, to: string): void {
  for (const name of readdirSync(from).filter(name => name.endsWith(".gz"))) renameSync(join(from, name), join(to, name));
}

function damageFiles(dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) writeFileSync(join(entry.parentPath, entry.name), "not kept rows");
  }
}

/** The archives each reader unpacked while `act` ran, by the name its reads are booked under. */
async function unpackedBy(t: TestContext, act: () => Promise<unknown>): Promise<Record<string, number>> {
  const reads: LedgerRotationReads[] = [];
  let now = 0;
  const restore = installLedgerRotationReadSink(read => reads.push(read), () => (now += 3_600_000));
  t.after(restore);
  await act();
  restore();
  const sites: Record<string, number> = {};
  for (const { site, inflates } of reads.flatMap(read => read.sites)) sites[site] = (sites[site] ?? 0) + inflates;
  return sites;
}
const OWN_SITE = "review.ts#proofReuseAgreementHistory";
/** Counts the shared reader too, so a review that goes back to it does not read as one that unpacked nothing. */
const forHistory = (sites: Record<string, number>) => (sites[OWN_SITE] ?? 0) + (sites["replay-harness.ts#readGoldenReplayLedger"] ?? 0);

test("a review unpacks only the archives no earlier review read for the proof agreement history", async t => {
  const { review, ledger } = reviewFixture(t, historyArchives);
  assert.equal(forHistory(await unpackedBy(t, () => review())), 2);
  assert.equal(forHistory(await unpackedBy(t, () => review())), 0);
  writeLedger([], { dir: join(ledger.dir, "later"), rotations: [
    { at: "2026-01-05T00:00:00.000Z", gz: true, rows: [historyRow("2026-01-05T00:00:00.000Z", [disagreement])] }] });
  moveArchive(join(ledger.dir, "later"), ledger.dir);
  assert.equal(forHistory(await unpackedBy(t, () => review())), 1);
});

test("the proof agreement read is booked under its own name", async t => {
  const { review } = reviewFixture(t, historyArchives);
  assert.equal((await unpackedBy(t, () => review()))[OWN_SITE], 2);
});

test("the recorded audit share is the same from kept rows as from the archives", async t => {
  const { review, ledger } = reviewFixture(t, historyArchives);
  const shares: unknown[] = [];
  const kept = join(ledger.dir, "cache");
  for (const before of [() => {}, () => {}, () => rmSync(kept, { recursive: true, force: true }), () => damageFiles(kept)]) {
    before();
    shares.push((await review()).row.recorded_audit_share);
  }
  assert.deepEqual(shares, [1 / 2, 1 / 4, 1 / 6, 1 / 8]);
});
