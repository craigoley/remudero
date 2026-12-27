/**
 * W1-T18309: a second review of an already-landed head renders the same findings page, so the landing has nothing to
 * push. That was ledgered as review.record_write_failed although the private repository already held the page.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { publishOpsReviewFindings, type OpsReviewRecord } from "#src/cli/commands/review.js";
import { landingIdentity, landReviewFindingsAsync, reviewFindingsRelPath } from "#src/lib/feedback-landing.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { readLedgerLines } from "#src/lib/status.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { originWithClone } from "#test/helpers/git-repo.js";

const OPS = { owner: "fixture", repo: "remudero-ops" };
const HEAD = "ab".repeat(20);
const PR = 18309;
const REL = reviewFindingsRelPath(PR, HEAD);

const record: OpsReviewRecord = {
  version: 1, task_id: "W1-T18309X", pr_url: `https://github.com/fixture/remudero/pull/${PR}`, head_sha: HEAD,
  state: "failure", review_decision_digest: "d", criteria: [], reasons: ["a reason"], findings: [],
};

/** A state directory naming the private repository, and that repository's checkout and bare origin. */
function instance(t: TestContext) {
  const root = makeTempDir("w18309-instance");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(root, "repos"), { recursive: true });
  const checkout = join(root, "repos", OPS.repo);
  const origin = originWithClone(checkout, { scope: t }).origin.dir;
  writeFileSync(planDestinationPath(stateDir), JSON.stringify({ repository: `${OPS.owner}/${OPS.repo}`, kinds: ["decision"] }));
  const ledgerPath = join(root, "ledger.ndjson");
  const log = (step: string, extra?: Record<string, unknown>) =>
    appendLedger(ledgerPath, { run_id: "fixture", task_id: record.task_id, step, ...extra });
  const rows = () => readLedgerLines(ledgerPath).filter((row) => row.step === "review.record_write_failed");
  return { stateDir, checkout, origin, log, rows };
}

const answer = (args: string[]): string => {
  if (args[0] === "pr" && args[1] === "list") return "[]";
  if (args[0] === "pr" && args[1] === "create") return "https://github.com/fixture/remudero-ops/pull/7\n";
  if (args[0] === "api") return "{}";
  throw new Error(`unexpected gh call: ${args.join(" ")}`);
};
const land: typeof landReviewFindingsAsync = (dir, input) =>
  landReviewFindingsAsync(dir, input, { gh: answer, ghAsync: async (args: string[]) => answer(args) });

/** Lands the page once, then merges the landing branch into the private main, as its pull request would. */
async function landAndMerge(f: ReturnType<typeof instance>): Promise<void> {
  assert.equal(await publishOpsReviewFindings(f.stateDir, record, { prNumber: PR, capped: false }, f.log, land), "landed");
  const branch = landingIdentity({ family: "review-findings", targetRepository: OPS, sourceRepository: OPS }).branch;
  execFileSync("git", ["-C", f.origin, "update-ref", "refs/heads/main", `refs/heads/${branch}`]);
  execFileSync("git", ["-C", f.checkout, "fetch", "--quiet", "origin"]);
}

test("W1-T18309: review.record_write_failed no longer recurs", async (t) => {
  const f = instance(t);
  await withLiveWritesAllowed(async () => {
    await landAndMerge(f);
    const said: string[] = [];
    const again = await publishOpsReviewFindings(f.stateDir, record, { prNumber: PR, capped: false }, f.log, land,
      (line) => said.push(line));
    assert.equal(again, "landed", JSON.stringify(f.rows()));
    assert.match(said.join("\n"), /landed privately/);
  });
  assert.deepEqual(f.rows(), []);
});

test("W1-T18309: the symptom is still recorded when its failure occurs", async (t) => {
  const f = instance(t);
  const nothing = async () => ({ landed: false, files: [] });
  const publish = (page: OpsReviewRecord, lander: typeof landReviewFindingsAsync) =>
    publishOpsReviewFindings(f.stateDir, page, { prNumber: PR, capped: false }, f.log, lander);
  // No pull request and no page on the private main.
  assert.equal(await publish(record, nothing), "refused");
  await withLiveWritesAllowed(() => landAndMerge(f));
  // The private main holds an older page at this path, so these findings are not there.
  assert.equal(await publish({ ...record, reasons: ["a new reason"] }, nothing), "refused");
  // An error the landing names stays a failure even though the page is on main.
  assert.equal(await publish(record, async () => ({ landed: false, files: [], error: "push refused" })), "refused");
  // A host that names no private destination can show nothing.
  rmSync(planDestinationPath(f.stateDir));
  assert.equal(await publish(record, nothing), "refused");
  const reasons = f.rows().map((row) => String(row.reason));
  assert.equal(reasons.length, 4, JSON.stringify(reasons));
  assert.ok(reasons[0]!.includes("its main could not be read") && reasons[0]!.includes(REL), reasons[0]);
  assert.match(reasons[1]!, /its main holds a different page/);
  assert.equal(reasons[2], "push refused");
  assert.match(reasons[3]!, /no private plan destination is named/);
});
