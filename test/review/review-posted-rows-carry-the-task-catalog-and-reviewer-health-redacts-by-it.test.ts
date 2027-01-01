import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reviewCommand, runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import type { MainRepairLane } from "#src/lib/main-health-rung.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { drainReviewOutbox, postReviewStatusGuarded, reviewOutboxEntryPath, type ReviewVerdict } from "#src/lib/review.js";
import { renderReviewEvidenceRecord } from "#src/lib/review-evidence-record.js";
import {
  classifyReviewerHealthRow, evaluateReviewerHealthNow, REVIEW_EVIDENCE_RETAINED_ON_HOST, settleReviewerModelJudgment,
} from "#src/lib/reviewer-health.js";
import { readLedgerLines } from "#src/lib/status.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SUITE = "test/review/review-posted-rows-carry-the-task-catalog-and-reviewer-health-redacts-by-it.test.ts";
const TASK = "W1-T13948";
const PULL = "https://github.com/acme/subject/pull";
const PR = `${PULL}/1`;
const SHA = "a".repeat(40);
const AT = "2026-11-21T12:00:00.000Z";
const ACCEPTANCE = { claim: "the marker is present", proof: "grep: READY in src/marker.ts" };
const OPS = "acme/ops";
const TASK_YAML = `- id: ${TASK}
  title: Catalog fixture
  repo: subject
  depends_on: []
  type: implement
  priority: 0
  risk: low
  files: [src/marker.ts]
  acceptance:
    - claim: ${ACCEPTANCE.claim}
      proof: "${ACCEPTANCE.proof}"
`;
const hash = (text: string) => createHash("sha1").update(text).digest("hex");

function opsApi(): OpsCatalogApi {
  const commit = hash("ops commit"), root = hash("ops root"), plan = hash("ops plan");
  const blob = hash(`blob ${Buffer.byteLength(TASK_YAML)}\0${TASK_YAML}`);
  const replies: Record<string, unknown> = {
    "": { id: 42, full_name: OPS, default_branch: "main" },
    "/git/ref/heads/main": { object: { type: "commit", sha: commit } },
    [`/git/commits/${commit}`]: { sha: commit, tree: { sha: root } },
    [`/git/trees/${root}`]: { sha: root, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] },
    [`/git/trees/${plan}`]: { sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] },
    [`/git/blobs/${blob}`]: { sha: blob, encoding: "base64", size: Buffer.byteLength(TASK_YAML), content: Buffer.from(TASK_YAML).toString("base64") },
  };
  return async path => {
    const base = `repos/${OPS}`;
    assert.ok(path.startsWith(base));
    const key = path.slice(base.length);
    assert.ok(Object.hasOwn(replies, key), path);
    return replies[key];
  };
}

for (const catalog of ["public", "ops", undefined] as const) {
  test(`${SUITE} writes the ${catalog ?? "unknown"} catalog on fresh, restored and confirmed verdicts`, async t => {
    const { dir: root } = ownedFixtureDir(t, "t13948-review");
    const { clone: subject } = originWithClone(join(root, "repos", "subject"), { scope: t, seed: {
      "plan/tasks.yaml": catalog === "public" ? TASK_YAML : "[]\n",
      "src/marker.ts": "READY\n",
    } });
    const head = subject.git("rev-parse", "HEAD");
    const ledgerPath = join(root, "state", "ledger.ndjson");
    mkdirSync(join(root, "state"));
    if (catalog === "ops") writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository: OPS, kinds: [] }));
    const view = { number: 1, state: "open", merged: false, html_url: PR,
      body: catalog === undefined ? `## Acceptance\n- ${ACCEPTANCE.claim} | ${ACCEPTANCE.proof}\n` : `Remudero-Task: ${TASK}`,
      head: { ref: catalog === undefined ? "topic" : `run-${TASK}-1`, sha: head }, updated_at: AT };
    const host = {
      GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
      reviewWorktreeAsync: { fetch: () => {} }, acceptedReviewAttemptId: () => undefined, liveWorkerRunIds: new Set<string>(),
      reviewWorkerLockId: (runId: string) => runId, reviewSubjectGit: (_dir: string, args: string[]) =>
        args[0] === "config" ? "https://github.com/acme/subject.git" : subject.git(...args),
      readHeadShaRest: () => head, reviewPostedDescription: (verdict: ReviewVerdict) => verdict.summary,
      reviewerClockBoundMs: () => 120_000,
    } as unknown as ReviewCommandHost;
    let computed: Awaited<ReturnType<typeof runReview>> | undefined;
    let replayPosts = 0;
    const command = () => reviewCommand(host, "1", ["--repo", "subject"], {
      loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/unused" }) as Config,
      resolveOwnerRepo: () => ({ owner: "acme", repo: "controller" }), fetchView: () => view,
      fetchHead: () => {}, taskLookup: { api: opsApi() }, executionMode: "deterministic",
      materialize: () => ({ worktreePath: subject.dir }),
      withMaterialized: async (_path, _repo, action) => action(),
      buildBaseProof: () => ({ baseCheckoutDir: undefined, baseUnreadablePaths: new Set(), baseIsCheckout: false, addedTestFiles: new Set() }),
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: head, originMainSha: head, advance: "none" }),
      postReviewPending: async () => ({ posted: true }),
      readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
      postStatus: async () => ++replayPosts === 1 ? { posted: true } : { posted: false, replayed: true },
      arm: () => "ledger-refused",
      runReview: async args => {
        if (computed !== undefined) return { ...computed, decisionDisposition: "replayed" };
        computed = await runReview(host, {
          ...args, headCheckoutDir: subject.dir, platform: "linux", readReviewReuseFacts: () => undefined, spawnReviewer: true,
          log: (step, row) => {
            if (step === "review.posted") {
              const digest = row?.review_input_digest;
              assert.equal(typeof digest, "string");
              const entry = JSON.parse(readFileSync(reviewOutboxEntryPath(ledgerPath, PR, String(digest)), "utf8"));
              assert.equal(entry.catalog, catalog);
            }
            return args.log(step, row);
          },
          requireSemanticReview: false, reviewerMount: { model: "sonnet", effort: "medium", maxTurns: 10, contextBudget: 120000 },
          reviewerSpawnWorker: async () => ({ sessionId: "judge", text: "REVIEW_VERDICT 1: PASS", blocks: [],
            stderr: "", exit: { kind: "exit", code: 0 }, costUsd: 0, numTurns: 1, permissionDenials: [], childEnvKeys: [],
            model: "sonnet", effort: "medium", provider: "claude", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
            modelUsage: {}, compactionEvents: [], qualitySuspect: false, subtype: "success", isError: false, apiError: false }),
          disarm: () => "not-armed", arm: () => "ledger-refused",
        });
        return computed;
      },
    });
    await withGhShim([
      { when: "pulls/1/reviews", stdout: "[]" },
      { when: "pulls/1", stdout: JSON.stringify(view) },
      { when: "pr diff", stdout: "diff --git a/src/marker.ts b/src/marker.ts\n--- /dev/null\n+++ b/src/marker.ts\n@@ -0,0 +1 @@\n+READY\n" },
      { when: "pr view", stdout: '{"state":"OPEN"}' },
      { when: "/statuses?", stdout: "[[]]" },
      { when: "/status", stdout: '{"statuses":[]}' },
      { when: "api ", stdout: "{}" },
    ], async gh => {
      assert.equal(await command(), 0);
      assert.equal(computed?.decisionDisposition, "computed");
      const status = { context: "remudero-review", state: "success", id: 2 };
      gh.addRoute({ when: `commits/${head}/status`, stdout: JSON.stringify({ statuses: [status] }) });
      gh.addRoute({ when: `commits/${head}/statuses?per_page=100`, stdout: JSON.stringify([status]) });
      assert.equal(await command(), 0);
      assert.equal(await command(), 0);
    });
    const rows = readLedgerLines(ledgerPath).filter(row => row.step === "review.posted");
    assert.deepEqual(rows.map(row => [row.status_recovered, row.status_confirmed]), [
      [undefined, undefined], [true, undefined], [undefined, true],
    ]);
    for (const row of rows) {
      assert.equal(Object.hasOwn(row, "catalog"), catalog !== undefined);
      assert.equal(row.catalog, catalog);
    }
  });

  test(`${SUITE} keeps the ${catalog ?? "unknown"} catalog through the outbox writer and drain`, async t => {
    const { dir } = ownedFixtureDir(t, "t13948-outbox");
    const ledgerPath = join(dir, "ledger.ndjson");
    const reviewInputDigest = "v2:outbox";
    const code = { status: "fresh", codeSha: SHA, originMainSha: SHA, advance: "none" } as const;
    const core = { owner: "acme", repo: "subject", sha: SHA, taskId: TASK, ledgerPath, prUrl: PR, reviewInputDigest,
      fetchLifecycle: () => ({ merged: false, closed: false }),
      readReviewStatusHistory: async () => ({ kind: "readable" as const, failures: [] }) };
    const verdict: ReviewVerdict = { state: "failure", criteria: [], summary: "fixture failure",
      testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false };
    const entryPath = reviewOutboxEntryPath(ledgerPath, PR, reviewInputDigest);
    const staged = await postReviewStatusGuarded({
      ...core, catalog, runId: "staged", state: "failure", evidence: "executed", verdict, outboxBeforePost: true,
      ...(catalog === "public" ? { reviewDecisionDigest: "d".repeat(64) } : {}),
      reviewerCodeFreshness: code, commentBody: () => undefined,
      post: () => { throw new Error("status unavailable"); },
    });
    assert.equal(staged.posted, false);
    const entry = JSON.parse(readFileSync(entryPath, "utf8"));
    assert.equal(Object.hasOwn(entry, "catalog"), catalog !== undefined);
    assert.equal(entry.catalog, catalog);
    const drain = (post: () => void) => drainReviewOutbox({ ...core, runId: "drain", judgeReviewerCode: async () => code, post,
      commentDeps: { fetchNewestReview: () => undefined, postReview: () => {} } });
    assert.equal((await drain(() => { throw new Error("status still unavailable"); })).outcome, "held");
    assert.equal(JSON.parse(readFileSync(entryPath, "utf8")).catalog, catalog);
    assert.equal((await drain(() => {})).outcome, "posted");
    const rows = readLedgerLines(ledgerPath).filter(row => row.step === "review.posted");
    assert.equal(rows.length, 1);
    assert.equal(Object.hasOwn(rows[0]!, "catalog"), catalog !== undefined);
    assert.equal(rows[0]!.catalog, catalog);
  });
}

type Row = Record<string, unknown>;
function fail(pr: number, catalog?: "public" | "ops", taskId = TASK) {
  const clause = `review clause for ticket ${pr}`;
  return {
    step: "review.posted", host: "fixture", ts: AT, task_id: taskId, pr_url: `${PULL}/${pr}`, head_sha: hash(String(pr)),
    reviewer_code_sha: SHA, state: "failure", evaluator_provenance: { routedModel: "diverged" },
    review_input_digest: `v2:${hash(String(pr)).padEnd(64, "0")}`, clause,
    reasons: [`proof passed (semantic downgrade): ${clause}`],
    ...(catalog === undefined ? {} : { catalog }),
  };
}

function evidence(row: ReturnType<typeof fail>, catalog: "public" | "ops") {
  const body = renderReviewEvidenceRecord({
    ...row, state: "failure", decision_verdict: { criteria: [] }, unmet_criteria: [],
    capped: false, plan_only: false, partially_executed: false,
  }, catalog);
  return [{ body, created_at: AT, updated_at: AT, user: { login: "remudero-fleet[bot]", type: "Bot" } }];
}

async function incident(t: TestContext, rows: Row[], records = new Map<string, ReturnType<typeof evidence>>()) {
  const { dir } = ownedFixtureDir(t, "t13948-incident");
  const statePath = join(dir, "reviewer-health.json");
  const created: string[] = [], reads: string[] = [];
  const verdicts = Array.from({ length: 60 }, (_, i) => ({
    ...fail(1000 + i, undefined, `PR-${1000 + i}`),
    state: i < 30 ? "success" : "failure",
    evaluator_provenance: { routedModel: i < 30 ? "baseline" : "diverged" },
  }));
  const readRows = async () => ({ rows: [...verdicts, ...rows], cursor: { liveOffset: 1 } });
  const issues = {
    create: async (_title: string, body: string) => { created.push(body); return "https://github.com/acme/subject/issues/1"; },
    listOpen: async () => [], ensureLabel: async () => true, closeWithComment: async () => {},
  };
  const unexpected = async (): Promise<never> => { throw new Error("no repair in a model divergence"); };
  const lane: MainRepairLane = { openFixPr: unexpected, openRevertPr: unexpected, readPr: unexpected, closePr: unexpected };
  await evaluateReviewerHealthNow({
    originMainSha: SHA,
    readEvidenceJson: async args => {
      const pr = /\/issues\/(\d+)\/comments/.exec(args[1] ?? "")?.[1];
      assert.ok(pr);
      reads.push(pr);
      return [records.get(pr) ?? []];
    },
  }, statePath, readRows, unexpected, { issues, ledgerPath: join(dir, "ledger.ndjson"), runId: TASK }, lane, () => {}, { iso: () => AT });
  await settleReviewerModelJudgment(statePath);
  assert.equal(created.length, 1, "the divergent model opened an incident");
  return { body: created[0]!, reads };
}

test("W1-T13948 criterion 2: a public filed FAIL quotes its own clauses without reading evidence", async t => {
  const row = fail(21, "public");
  const classified = classifyReviewerHealthRow(row);
  assert.equal(classified?.kind === "outcome" && classified.published, true);
  const { body, reads } = await incident(t, [row]);
  assert.ok(body.includes(`  - ${row.clause}`));
  assert.deepEqual(reads, []);
});

test("W1-T13948 criterion 3: ops FAILs stay on the host despite a synthetic id or an approving record", async t => {
  const synthetic = fail(31, "ops", "PR-31");
  const filed = fail(32, "ops");
  const classified = classifyReviewerHealthRow(synthetic);
  assert.equal(classified?.kind === "outcome" && classified.published, false);
  const { reviewer_code_sha: _sha, ...awaitingAttribution } = filed;
  const { body, reads } = await incident(t, [synthetic, awaitingAttribution,
    { step: "review.ran_from_fresh_tree", host: filed.host, pr: 32, origin_main_sha: SHA }],
    new Map([["32", evidence(filed, "public")]]));
  assert.ok(body.includes("acme/subject#31") && body.includes("acme/subject#32"));
  assert.ok(!body.includes(synthetic.clause) && !body.includes(filed.clause));
  assert.equal(body.split(REVIEW_EVIDENCE_RETAINED_ON_HOST).length - 1, 2);
  assert.deepEqual(reads, []);
});

test("W1-T13948 criterion 4: legacy FAILs still need an unfiled id or approval from their own public record", async t => {
  const unfiled = fail(41, undefined, "PR-41");
  const approved = fail(42);
  const ops = fail(43);
  const unavailable = fail(44);
  const unapproved = "unapproved clause on the same FAIL";
  const { body, reads } = await incident(t, [
    unfiled, { ...approved, reasons: [...approved.reasons, `(semantic downgrade): ${unapproved}`] }, ops, unavailable,
  ], new Map([["42", evidence(approved, "public")], ["43", evidence(ops, "ops")]]));
  assert.ok(body.includes(unfiled.clause) && body.includes(approved.clause));
  for (const hidden of [ops.clause, unavailable.clause, unapproved]) assert.ok(!body.includes(hidden));
  assert.ok(body.includes(REVIEW_EVIDENCE_RETAINED_ON_HOST));
  assert.deepEqual(reads.sort(), ["42", "43", "44"]);
});
