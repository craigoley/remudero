/**
 * W1-T16784 — a refreshed head of an ops-filed task reads its review contract from the ops catalog.
 *
 * The review records an ops task's contract from its ops catalog record (findTaskInCatalogs). The sweep read only the
 * public plan, found no record, and recomputed the contract from the PR body, which carries no declared files, risk,
 * budget or narrative. So every refreshed head of an ops task read reuse_refused "contract" (41 of 45 refusals on the
 * host, 12-11..12-12) and took a full review although nothing it judged had changed.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ownDiffDigestFromCompareFiles } from "#src/lib/open-prs-rest.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { reviewContractDigest, reviewTaskNarrative } from "#src/lib/review.js";
import { reviewReuseVerdict } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync } from "#src/run-task.js";

const PR = 16784;
const URL = `https://github.com/craigoley/remudero/pull/${PR}`;
const OLD = "a".repeat(40);
const HEAD = "b".repeat(40);
const TASK_ID = "W1-T16784X";
const FILES = [{ filename: "src/example.ts", status: "modified", sha: "blob1" }];
const OPS_TASK = {
  id: TASK_ID, acceptance: [{ claim: "the ops contract", proof: "grep: example in src/example.ts" }],
  files: ["src/example.ts"], risk: "medium", budget_usd: 6, design: "the ops design",
} as unknown as Task;
const BODY = `## Acceptance\n- the ops contract | grep: example in src/example.ts\n\nRemudero-Task: ${TASK_ID}\n`;
const EMPTY: Plan = { tasks: [], byId: new Map() } as unknown as Plan;
const opsSnapshot = (tasks: Task[]): OpsCatalogSnapshot => ({
  outcome: "ok", plan: { tasks, byId: new Map(tasks.map((t) => [t.id, t])) } as unknown as Plan,
  counts: { treeEntries: 0, shards: 0, bytes: 0, passes: 1, fetchedObjects: [], cachedObjects: 0 },
}) as OpsCatalogSnapshot;

function fixture(opts: { mainPlan?: Plan; posted?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "rmd-ops-contract-"));
  const ledgerPath = join(root, "ledger.ndjson");
  const reviewed = reviewContractDigest({
    taskId: TASK_ID, acceptance: OPS_TASK.acceptance!, declaredFiles: OPS_TASK.files, risk: OPS_TASK.risk,
    budgetUsd: OPS_TASK.budget_usd, ...reviewTaskNarrative(OPS_TASK),
  });
  const now = Date.now();
  const rows = opts.posted === false ? [] : [{
    ts: new Date(now - 60_000).toISOString(), run_id: "review-old", task_id: TASK_ID, step: "review.posted",
    state: "success", head_sha: OLD, pr_url: URL, own_diff_digest: ownDiffDigestFromCompareFiles(FILES),
    merge_base_sha: "base1", review_contract_digest: reviewed, capped: false,
  }];
  writeFileSync(ledgerPath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const fetch = (args: string[]): unknown => {
    const path = args[args.length - 1];
    if (path.includes("pulls?state=open")) return [{
      number: PR, html_url: URL, head: { ref: `run-${TASK_ID}-1`, sha: HEAD }, body: BODY, auto_merge: null,
      state: "open", created_at: new Date(now - 120_000).toISOString(), updated_at: new Date(now - 30_000).toISOString(),
    }];
    if (path.includes("check-runs")) return { check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] };
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.includes(`/pulls/${PR}/files`)) return FILES;
    if (path.endsWith(`/pulls/${PR}`)) return { mergeable: true, mergeable_state: "clean" };
    if (path.includes("/compare/")) return { merge_base_commit: { sha: "base1" }, files: FILES };
    if (path.includes("/git/ref/heads/main")) return { object: { sha: "c".repeat(40) } };
    assert.fail(`unexpected GitHub read: ${path}`);
  };
  const logged: string[] = [];
  return {
    ledgerPath, reviewed, logged,
    deps: {
      fetchAsync: async (args: string[]) => fetch(args),
      requiredContexts: () => ["ci"], readCiGateRequired: () => ["ci"], fetchCiFailureEvidence: () => [],
      readMainPlan: () => opts.mainPlan ?? EMPTY,
      log: (step: string) => void logged.push(step),
    },
    rows: () => readFileSync(ledgerPath, "utf8").trim().split("\n").filter(Boolean).map((row) => JSON.parse(row)),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("W1-T16784 criterion 1: a refreshed head of an ops-filed task reads its contract from the ops catalog and reuses its review", async () => {
  const f = fixture();
  let reads = 0;
  try {
    const [view] = await buildOpenPrViewsAsync("o", "r", f.ledgerPath, {
      ...f.deps, readOpsCatalog: () => { reads++; return opsSnapshot([OPS_TASK]); },
    } as never);
    assert.equal(view.reviewOrphanedByPush, true);
    assert.equal(view.currentContractDigest, f.reviewed, "the current contract is the ops record's, as the review recorded");
    assert.equal(reviewReuseVerdict(view).kind, "reuse");
    assert.equal(reads, 1, "the catalog is read once for the pass");
  } finally { f.cleanup(); }
});

test("W1-T16784 criterion 2: invariant:public-and-unread-unchanged — a public task, an unorphaned head and an unread catalog keep the public-plan read", async () => {
  // A public task: its record is the public plan's, and the ops catalog is never read.
  const pub = fixture({ mainPlan: { tasks: [OPS_TASK], byId: new Map([[TASK_ID, OPS_TASK]]) } as unknown as Plan });
  try {
    const [view] = await buildOpenPrViewsAsync("o", "r", pub.ledgerPath, {
      ...pub.deps, readOpsCatalog: () => assert.fail("a public task never reads the ops catalog"),
    } as never);
    assert.equal(view.currentContractDigest, pub.reviewed);
  } finally { pub.cleanup(); }
  // A head no push orphaned has nothing to reuse, so the catalog is not read.
  const fresh = fixture({ posted: false });
  try {
    await buildOpenPrViewsAsync("o", "r", fresh.ledgerPath, {
      ...fresh.deps, readOpsCatalog: () => assert.fail("an unorphaned head never reads the ops catalog"),
    } as never);
  } finally { fresh.cleanup(); }
  // An unread catalog (a throw, or a refused snapshot) leaves the body's contract, as before: a full review.
  for (const { read, named } of [
    { read: () => { throw new Error("ops read refused"); }, named: 1 },
    { read: () => ({ ...opsSnapshot([]), outcome: "refused" }), named: 0 },
  ]) {
    const f = fixture();
    try {
      const [view] = await buildOpenPrViewsAsync("o", "r", f.ledgerPath, { ...f.deps, readOpsCatalog: read } as never);
      assert.notEqual(view.currentContractDigest, f.reviewed);
      assert.equal(reviewReuseVerdict(view).kind, "full-review");
      assert.equal(f.logged.filter((step) => step === "sweep.review_reuse.ops_catalog_unread").length, named,
        "a thrown read is named; a refused snapshot carries its own outcome");
    } finally { f.cleanup(); }
  }
});
