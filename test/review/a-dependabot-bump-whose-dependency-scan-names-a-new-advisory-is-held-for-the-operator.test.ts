import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  buildDepReviewEscalation, buildDepReviewRefusedPathEscalation, decideDepReview, DEPENDENCY_SCAN_CHECK,
  introducedAdvisoryIds, readSelectedDepReviewChecks, reconcileDepReviewHold, reconcileDependabotOwnRed,
  redCheckEvidence, versionRefusingVerdicts, type DepReviewCheck, type DepReviewRequired, type DepReviewResult,
} from "#src/lib/dep-review.js";
import { operatorNotifyLogins, type IssueGateway } from "#src/lib/escalate.js";

const ADVISORY = "GHSA-x3ff-w252-2g7j";
const SCAN = "Dependency scan / osv-scan";
const DEPENDABOT = { login: "app/dependabot" };
const TITLE = "build(deps): bump example from 1.0.0 to 1.0.1";
const MANIFEST_DIFF = "diff --git a/package.json b/package.json\n--- a/package.json\n+++ b/package.json\n";
const REQUIRED: DepReviewRequired = { kind: "required", names: ["ci-gate"] };
const ci: DepReviewCheck = { name: "ci-gate", conclusion: "SUCCESS" };

const decide = (checks: DepReviewCheck[], required: DepReviewRequired | undefined = REQUIRED, title = TITLE) =>
  decideDepReview({ author: DEPENDABOT, title, body: "", diff: MANIFEST_DIFF, checks, required });

test("W1-T16242 criterion 1: a dependency scan red naming a new advisory holds the bump", () => {
  for (const name of [SCAN, "scan-pr / osv-scan"]) {
    const held = decide([ci, { name, conclusion: "FAILURE", introducedAdvisories: [ADVISORY] }], REQUIRED, "bump example from 1.0.0 to 1.0.1");
    assert.equal(held.decision, "hold");
    assert.deepEqual(held.redChecks, [name]);
    assert.deepEqual(held.introducedAdvisories, { [name]: [ADVISORY] });
    assert.deepEqual(held.advisoryRed, []);
    assert.equal(held.reason, `dependency scan reports a vulnerability this bump introduces: ${name} (${ADVISORY})`);
    assert.doesNotMatch(held.reason, /required check\(s\)/);

    // origin/main: the same red with no ids is advisory, and the bump arms.
    const onMain = decide([ci, { name, conclusion: "FAILURE" }]);
    assert.equal(onMain.decision, "arm");
    assert.deepEqual(onMain.advisoryRed, [name]);
    assert.equal(onMain.introducedAdvisories, undefined);
  }
  const both = decide([{ name: "ci-gate", conclusion: "FAILURE" }, { name: SCAN, conclusion: "FAILURE", introducedAdvisories: [ADVISORY] }]);
  assert.equal(both.decision, "hold");
  assert.deepEqual(both.redChecks, ["ci-gate", SCAN]);
  assert.equal(both.reason, `required check(s) not green: ci-gate; dependency scan reports a vulnerability this bump introduces: ${SCAN} (${ADVISORY})`);
  const major = decide([ci, { name: SCAN, conclusion: "FAILURE", introducedAdvisories: [ADVISORY] }], REQUIRED, "bump example from 1.0.0 to 2.0.0");
  assert.notEqual(major.decision, "hold", "a major bump keeps its migrate/escalate verdict and reason");
  assert.deepEqual(major.redChecks, []);
});

type Annotation = Record<string, unknown>;

function readFixture(options: { annotations?: (path: string) => unknown; extraChecks?: Array<Record<string, unknown>> } = {}) {
  const sha = "a".repeat(40), url = "https://github.com/craigoley/remudero/pull/2841", body = "body";
  const target = { number: 2841, url, headSha: sha, body };
  const pull = { id: 8, number: 2841, html_url: url, state: "open", merged: false, head: { sha },
    base: { repo: { id: 55, full_name: "craigoley/remudero" } }, body };
  const run = (id: number, name: string, conclusion: string) => ({ id, name, head_sha: sha, status: "completed", conclusion, started_at: "2026-12-09T11:00:00Z" });
  const checks = [run(101, "ci-gate", "success"), run(102, SCAN, "failure"), run(103, "Scan", "failure"),
    run(104, "osv-scanner", "neutral"), ...(options.extraChecks ?? [])];
  const calls: string[] = [];
  const read = async (args: string[]) => {
    const path = args[1];
    calls.push(path);
    if (path.includes("/annotations")) return options.annotations?.(path) ?? [];
    if (path.includes("/pulls/")) return pull;
    if (path.includes("/check-runs")) return { total_count: checks.length, check_runs: checks };
    if (path.includes("/status")) return { sha, total_count: 0, statuses: [] };
    return { total_count: 0, workflow_runs: [] };
  };
  return { target, calls, read, annotationCalls: () => calls.filter((c) => c.includes("/annotations")) };
}

const failure = (message: string, title = "osv-scanner"): Annotation => ({ annotation_level: "failure", title, message });

test("W1-T16242 criterion 2: the selected check read attaches each red dependency scan's advisory ids", async () => {
  const table = `| Package | Advisory |\n| example | [${ADVISORY}](https://osv.dev/${ADVISORY}) |\n${ADVISORY}`;
  const f = readFixture({ annotations: () => [failure(table), { annotation_level: "warning", message: "see https://osv.dev/GHSA-aaaa-bbbb-cccc" }] });
  const seen = await readSelectedDepReviewChecks("craigoley", "remudero", f.target, f.read);
  assert.equal(seen.kind, "observed");
  if (seen.kind !== "observed") return;
  assert.deepEqual(seen.checks.find((c) => c.name === SCAN)?.introducedAdvisories, [ADVISORY], "PR #2841's table yields one deduped id");
  assert.deepEqual(f.annotationCalls(), ["repos/craigoley/remudero/check-runs/102/annotations?per_page=100&page=1"],
    "only the red check whose name carries the osv token is read");
  for (const name of ["ci-gate", "Scan", "osv-scanner"]) {
    assert.equal(seen.checks.find((c) => c.name === name)?.introducedAdvisories, undefined, `${name} carries no ids`);
  }

  const incomplete = readFixture({ annotations: () => [failure("error: incomplete comparison of this head with its base")] });
  const none = await readSelectedDepReviewChecks("craigoley", "remudero", incomplete.target, incomplete.read);
  assert.equal(none.kind === "observed" && none.checks.find((c) => c.name === SCAN)?.introducedAdvisories?.length, 0);
  assert.deepEqual(none.kind === "observed" && none.checks.find((c) => c.name === SCAN)?.introducedAdvisories, []);

  const thrown = readFixture({ annotations: () => { throw new Error("annotations unavailable"); } });
  assert.deepEqual(await readSelectedDepReviewChecks("craigoley", "remudero", thrown.target, thrown.read),
    { kind: "unknown", reason: "dependency_scan_annotations_unreadable" });
  const notArray = readFixture({ annotations: () => ({ message: "Not Found" }) });
  assert.deepEqual(await readSelectedDepReviewChecks("craigoley", "remudero", notArray.target, notArray.read),
    { kind: "unknown", reason: "dependency_scan_annotations_unreadable" });

  const filler = Array.from({ length: 100 }, (_, i) => failure(`filler ${i}`));
  const paged = readFixture({ annotations: (path) => path.endsWith("page=1") ? filler : [failure(`https://osv.dev/${ADVISORY}`)] });
  const second = await readSelectedDepReviewChecks("craigoley", "remudero", paged.target, paged.read);
  assert.deepEqual(second.kind === "observed" && second.checks.find((c) => c.name === SCAN)?.introducedAdvisories, [ADVISORY]);
  assert.equal(paged.annotationCalls().length, 2, "a full page is followed by the next, a short page ends the read");

  assert.deepEqual(introducedAdvisoryIds([failure("CVE-2026-12345 and cve-2026-12345, GHSA-X3FF-W252-2G7J"), failure("see https://osv.dev/PYSEC-2026-7 and PYSEC-2026-8", `https://osv.dev/${ADVISORY}`)]),
    ["CVE-2026-12345", ADVISORY, "PYSEC-2026-7"]);
  assert.ok(DEPENDENCY_SCAN_CHECK.test("scan-pr / osv-scan") && !DEPENDENCY_SCAN_CHECK.test("Scan") && !DEPENDENCY_SCAN_CHECK.test("posvx"));
});

function holdFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-dep-advisory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const opened: Array<{ title: string; body: string; labels: string[] }> = [];
  const issues: IssueGateway = {
    create(title, body, labels) { opened.push({ title, body, labels }); return `https://github.com/craigoley/remudero/issues/${9000 + opened.length}`; },
    listOpen() { return opened.map((i, index) => ({ ...i, number: 9001 + index, url: `https://github.com/craigoley/remudero/issues/${9001 + index}` })); },
    closeWithComment() { /* nothing retires in these tests */ },
  };
  const headSha = "a".repeat(40);
  const base = { statePath: join(root, "PR2841.json"), prUrl: "https://github.com/craigoley/remudero/pull/2841", prNumber: 2841,
    title: TITLE, body: "", headSha, escalationDeps: () => ({ issues, ledgerPath: join(root, "ledger.ndjson"), runId: "run-test" }), log: () => undefined };
  return { root, opened, base, headSha };
}

test("W1-T16242 criterion 3: a held bump with a new advisory asks the named operator at once", async (t) => {
  const f = holdFixture(t);
  const result = decide([ci, { name: SCAN, conclusion: "FAILURE", introducedAdvisories: [ADVISORY] }]);
  const operatorLogins = ["craigoley", "second-op", "CraigOley"];
  const pass = () => reconcileDepReviewHold({ ...f.base, result, nowMs: 1_000, operatorLogins });
  await pass();
  assert.equal(f.opened.length, 1, "the first hold of the head opens the ask, not after the remedy stall");
  const body = f.opened[0].body;
  for (const login of operatorNotifyLogins(operatorLogins)) assert.match(body, new RegExp(`@${login}\\b`));
  assert.ok(body.includes(SCAN) && body.includes(ADVISORY) && body.includes(`https://osv.dev/${ADVISORY}`) && body.includes(TITLE));
  assert.ok(body.includes("decide the bump"));
  assert.doesNotMatch(body, /Do not override failing checks/);
  assert.doesNotMatch(body, /does not require routine human approval/);
  const escalation = buildDepReviewEscalation({ prUrl: f.base.prUrl, prNumber: 2841, title: TITLE, body: "", semverLevel: "patch",
    hold: { headSha: f.headSha, redChecks: result.redChecks, introducedAdvisories: result.introducedAdvisories, operatorLogins } });
  assert.ok(escalation.detail.startsWith("@craigoley @second-op"));
  assert.deepEqual(escalation.options.map((o) => [o.label, o.kind]), [["decide the bump", { type: "operator-only" }]]);
  assert.equal(escalation.taskId, "dep-review-hold-PR2841");

  const state = JSON.parse(readFileSync(f.base.statePath, "utf8"));
  assert.equal(state.asks.length, 1, "the ask is recorded in the hold state");
  await pass();
  await reconcileDepReviewHold({ ...f.base, result, nowMs: 1_000 + 3_600_000, operatorLogins });
  assert.equal(f.opened.length, 1, "a second pass on the same head opens none");

  // origin/main: a scan red with no ids is advisory, never held, and a required red asks only after the stall.
  const quiet = holdFixture(t);
  await reconcileDepReviewHold({ ...quiet.base, result: decide([{ name: "ci-gate", conclusion: "FAILURE" }]), nowMs: 1_000, operatorLogins });
  assert.equal(quiet.opened.length, 0, "the first sighting of an ordinary hold opens no ask");

  // No owned build can clear an introduced vulnerability.
  const capture = () => assert.fail("no owned-build proposal for an introduced advisory");
  const own = (r: DepReviewResult) => reconcileDependabotOwnRed({ statePath: join(f.root, "own.json"), owner: "craigoley", repo: "remudero",
    prUrl: f.base.prUrl, prNumber: 2841, title: TITLE, body: "", headSha: f.headSha, result: r, signal: "main-passes", nowMs: 5, capture, log: () => undefined });
  assert.equal(own(result), "none");
  const mixed = decide([{ name: "ci-gate", conclusion: "FAILURE" }, { name: SCAN, conclusion: "FAILURE", introducedAdvisories: [ADVISORY] }]);
  assert.equal(own(mixed), "observed", "a required red beside the scan still reaches the owned-build path");
});

test("W1-T16242 criterion 4: other reds decide as origin/main", () => {
  const arms = (name: string, extra: Partial<DepReviewCheck> = {}) => {
    const r = decide([ci, { name, conclusion: "FAILURE", ...extra }]);
    assert.equal(r.decision, "arm", name);
    assert.deepEqual(r.advisoryRed, [name]);
    assert.equal(r.introducedAdvisories, undefined);
  };
  for (const name of ["Scan", "Analyze (actions)", "mutation-ratchet-shard"]) arms(name, { introducedAdvisories: [ADVISORY] });
  arms(SCAN);
  arms(SCAN, { introducedAdvisories: [] });
  const neutral = decide([ci, { name: "osv-scanner", conclusion: "NEUTRAL", introducedAdvisories: [ADVISORY] }]);
  assert.equal(neutral.decision, "arm");
  assert.deepEqual(neutral.advisoryRed, []);
  const fallback = decide([{ name: SCAN, conclusion: "FAILURE", introducedAdvisories: [ADVISORY] }], { kind: "all-checks", fallback: "protection-none" });
  assert.equal(fallback.decision, "hold");
  assert.equal(fallback.reason, `required check(s) not green: ${SCAN}`);
  assert.equal(fallback.introducedAdvisories, undefined);
  const legacy = decideDepReview({ author: DEPENDABOT, title: TITLE, body: "", diff: MANIFEST_DIFF, checks: [{ name: SCAN, conclusion: "FAILURE" }] });
  assert.equal(legacy.reason, `required check(s) not green: ${SCAN}`);
});

test("W1-T16242 criterion 5: the core security merge path is unchanged", () => {
  const blocked: DepReviewCheck = { context: "security-merge-policy", state: "FAILURE", description: "blocked: advisory GHSA-x3ff-w252-2g7j" };
  const result = decide([ci, blocked]);
  assert.equal(result.decision, "arm");
  assert.deepEqual(result.advisoryRed, ["security-merge-policy"]);
  assert.equal(result.introducedAdvisories, undefined);
  const evidence = redCheckEvidence([ci, blocked], result);
  const verdicts = versionRefusingVerdicts(evidence);
  assert.deepEqual(verdicts.map((v) => [v.name, v.state, v.holding]), [["security-merge-policy", "FAILURE", false]]);
  const ask = buildDepReviewRefusedPathEscalation({ prUrl: "https://github.com/craigoley/remudero/pull/2841", prNumber: 2841, title: TITLE,
    headSha: "a".repeat(40), offendingFiles: ["src/x.ts"], verdicts, evidence });
  assert.equal(ask.taskId, "dep-review-refused-PR2841");
  assert.match(ask.detail, /security-merge-policy: blocked: advisory GHSA-x3ff-w252-2g7j/);
  assert.match(ask.detail, /Do not override the verdict\./);
  assert.deepEqual(ask.options.map((o) => o.label), ["decide the bump"]);
});
