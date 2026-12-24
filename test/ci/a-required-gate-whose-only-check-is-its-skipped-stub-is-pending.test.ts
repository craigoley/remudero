import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readCiGateRequiredNames, readPostedGates, readPostedGatesContract, type CiGateRequiredSource } from "#src/lib/ci-gate-required.js";
import type { FixProgressInput } from "#src/lib/fix-progress-judge.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { adoptMovedFixHead, DEFAULT_SWEEP_POLICY, pendingQualityGateNames, runSweep, type OpenPrView, type RollupCheckEntry,
  type SweepDeps } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const owner = "example-owner";
const repo = "managed-gates-fixture";
const HEAD = "a".repeat(40);
const core: CiGateRequiredSource = { repository: "craigoley/remudero", checkoutRoot: REPO_ROOT, isSelf: true };
const noLog = () => assert.fail("a readable contract writes no row");

const done = (name: string, conclusion: string, over: Partial<RollupCheckEntry> = {}): RollupCheckEntry =>
  ({ name, status: "COMPLETED", conclusion, workflowName: "CI", ...over });
const post = (name: string, conclusion: string) => done(name, conclusion, { externalId: "run:7:1:job:70" });

/** The rollup of a head whose light gates have not posted: real jobs green, every stub skipped. */
function headBeforeThePosts() {
  const required = readCiGateRequiredNames(core, noLog);
  const posted = readPostedGates(core, noLog);
  assert.ok(posted);
  const stubs = required.filter((name) => posted.gates.includes(name));
  // `rule-checks` is posted but has no stub, so until the post it is absent and already pending.
  const jobs = required.filter((name) => !stubs.includes(name) && name !== "rule-checks");
  const rollup = [...jobs.map((name) => done(name, "SUCCESS")), ...stubs.map((name) => done(name, "SKIPPED"))];
  return { required, posted, stubs, rollup, running: { name: posted.postedBy, status: "IN_PROGRESS", workflowName: "CI" } };
}

test("W1-T10818: a required gate seen only as its skipped stub is pending until its post lands", () => {
  const { required, posted, stubs, rollup, running } = headBeforeThePosts();
  assert.ok(stubs.includes("lint-plan") && stubs.includes("claims"), "the set is read from the checked-in ci.yml");
  assert.deepEqual(pendingQualityGateNames([...rollup, running], required, posted), ["rule-checks", ...stubs].sort());
  assert.deepEqual(pendingQualityGateNames([...rollup, { ...running, status: "QUEUED" }], required, posted), ["rule-checks", ...stubs].sort());
  for (const conclusion of ["SUCCESS", "FAILURE", "CANCELLED", "SKIPPED"]) {
    assert.deepEqual(pendingQualityGateNames([...rollup, running, post("lint-plan", conclusion)], required, posted),
      ["rule-checks", ...stubs].filter((name) => name !== "lint-plan").sort(), `a ${conclusion} post concludes its own gate only`);
  }
});

test("W1-T10818: a posting job that ends or never ran leaves no gate pending", () => {
  const { required, posted, rollup } = headBeforeThePosts();
  for (const conclusion of ["CANCELLED", "FAILURE", "TIMED_OUT", "SKIPPED", "STALE", "SUCCESS"]) {
    assert.deepEqual(pendingQualityGateNames([...rollup, done(posted.postedBy, conclusion)], required, posted), ["rule-checks"],
      `light-gates ended ${conclusion} with no post, so no post can still come`);
  }
  assert.deepEqual(pendingQualityGateNames([...rollup, { name: posted.postedBy, status: "COMPLETED", workflowName: "CI" }], required, posted), ["rule-checks"]);
  assert.deepEqual(pendingQualityGateNames(rollup, required, posted), ["rule-checks"], "no posting job on this head");
  const rerun = [{ ...done(posted.postedBy, "CANCELLED"), startedAt: "2026-01-01T00:00:00Z" },
    { name: posted.postedBy, status: "IN_PROGRESS", workflowName: "CI", startedAt: "2026-01-01T01:00:00Z" }];
  assert.ok(pendingQualityGateNames([...rollup, ...rerun], required, posted).includes("lint-plan"), "a re-run can still post");
});

test("W1-T10818: a skipped real job and an unreadable contract read as before", () => {
  const { required, posted, rollup, running, stubs } = headBeforeThePosts();
  const realJob = required.find((name) => !stubs.includes(name) && name !== "rule-checks")!;
  const skippedJob = rollup.map((entry) => entry.name === realJob ? done(realJob, "SKIPPED") : entry);
  assert.equal(pendingQualityGateNames([...skippedJob, running], required, posted).includes(realJob), false);

  const rows: Record<string, unknown>[] = [];
  const missing = readPostedGates({ ...core, checkoutRoot: "/missing-checkout" }, (step, fields) => rows.push({ step, ...fields }));
  assert.equal(missing, undefined);
  assert.equal(rows.length, 1, "the unread contract is visible, not only an empty answer");
  assert.equal(rows[0]!.step, "ci_gate.required_unreadable");
  assert.equal(rows[0]!.path, join("/missing-checkout", ".github", "workflows", "ci.yml"));
  assert.match(String(rows[0]!.reason), /ENOENT/);
  assert.deepEqual(pendingQualityGateNames([...rollup, running], required, missing), ["rule-checks"]);
  assert.deepEqual(pendingQualityGateNames([...rollup, running], required), ["rule-checks"]);
});

const workflow = (stubs: string[], posts: string[]) => ["jobs:", "  poster:", "    name: small-gates", "    steps:", "      - uses: checkout",
  "      - id: report-gates", "        run: |", "          report() {", "            local check_name=\"$1\"", "          }",
  ...posts.map((name) => `          report "${name}" "$OUTCOME"`),
  ...stubs.flatMap((name) => [`  ${name}-job:`, `    name: ${name}`, "    if: false"]),
  "  unnamed:", "    if: false", "  path-filtered:", "    if: needs.changes.outputs.code == 'true'", ""].join("\n");

test("W1-T10818: the posted gates are the if:false jobs the report step posts, under any names", () => {
  const managed = { ...core, repository: `${owner}/${repo}`, isSelf: false };
  const read = (text: string, source = core) => readPostedGatesContract(source, () => text);
  assert.deepEqual(read(workflow(["alpha", "retired"], ["alpha", "unnamed", "path-filtered", "no-job"])),
    { kind: "gates", postedBy: "small-gates", gates: ["alpha", "unnamed"] });
  assert.deepEqual(read(workflow(["beta"], ["beta"]).replace("    name: small-gates\n", "")),
    { kind: "gates", postedBy: "poster", gates: ["beta"] }, "changed text is parsed again; an unnamed job goes by its key");
  for (const text of ["", "jobs: {}", workflow(["alpha"], ["other"])]) {
    assert.deepEqual(read(text, managed), { kind: "none" });
    const own = read(text);
    assert.equal(own.kind, "unreadable", "core posts gates, so finding none means ci.yml changed shape");
  }
  assert.equal(read("jobs: [", managed).kind, "unreadable");
  assert.equal(readPostedGatesContract({ ...managed, checkoutRoot: "/missing-checkout" }).kind, "none", "a repository may have no ci.yml");
});

function managedBoard(t: TestContext, ci: string) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}posted-gates-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workflows = join(root, "repos", repo, ".github", "workflows");
  mkdirSync(workflows, { recursive: true });
  mkdirSync(join(root, "state"));
  writeFileSync(join(workflows, "ci-gate.yml"), `jobs:\n  ci-gate:\n    env:\n      REQUIRED: '["alpha", "lint-plan", "build"]'\n`);
  writeFileSync(join(workflows, "ci.yml"), ci);
  const ledgerPath = ledgerPathFor({ root, claudeBin: "/bin/true" });
  writeFileSync(ledgerPath, "");
  const pull = (number: number) => ({ number, html_url: `https://github.com/${owner}/${repo}/pull/${number}`, state: "open", draft: false,
    title: "fixture", body: "", head: { sha: HEAD, ref: `operator/${number}`, repo: { full_name: `${owner}/${repo}` } },
    base: { ref: "main" }, mergeable_state: "clean", commits: 1, changed_files: 1, updated_at: new Date().toISOString() });
  const skipped = (name: string) => ({ name, status: "completed", conclusion: "skipped" });
  const rows: Record<string, unknown>[] = [];
  const board = () => buildOpenPrViewsAsync(owner, repo, ledgerPath, {
    fetchAsync: (args: string[]) => {
      const path = args.at(-1) ?? "";
      if (path.includes("state=open")) return [pull(8), pull(9)];
      if (path.includes("/check-runs?")) return { check_runs: [skipped("alpha"), skipped("lint-plan"),
        { name: "build", status: "completed", conclusion: "failure" }, { name: "small-gates", status: "in_progress" }] };
      return path.endsWith("/status") ? { statuses: [] } : [];
    },
    requiredContexts: () => ["build"], readMainPlan: () => ({ tasks: [], byId: new Map() }), fetchCiFailureEvidence: () => [],
    log: (step, fields) => { rows.push({ step, ...fields }); },
  });
  return { board, unread: () => rows.filter((row) => row.step === "ci_gate.required_unreadable") };
}

test("W1-T10818: the board tells only the judge, from the pull request's own repository", async (t) => {
  const f = managedBoard(t, workflow(["alpha"], ["alpha"]));
  const views = await f.board();
  assert.equal(views.length, 2);
  for (const view of views) {
    assert.deepEqual(view.judgePendingChecks, ["alpha"], "core's lint-plan stub is not this repository's");
    assert.deepEqual(view.pendingRequiredChecks, [], "the list that fix hand-offs and merges wait on is unchanged");
  }
  assert.deepEqual(f.unread(), []);
});

test("W1-T10818: a board of two pull requests reads an unparseable ci.yml once and says so", async (t) => {
  const f = managedBoard(t, "jobs: [");
  const views = await f.board();
  assert.deepEqual(views.map((view) => view.judgePendingChecks), [[], []]);
  assert.equal(f.unread().length, 1);
  assert.equal(f.unread()[0]!.repository, `${owner}/${repo}`);
});

const pr = (over: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber: 8, prUrl: `https://github.com/${owner}/${repo}/pull/8`, taskId: "W1-T1", headSha: HEAD, checksState: "red",
  reviewState: "pending", unmetCriteria: [], priorStrikes: 1, autoMergeArmed: false, lastActivityAt: new Date().toISOString(),
  redRequiredChecks: ["build"], ciFailures: [{ name: "build", logTail: "not ok 1 - red" }], ...over,
});

test("W1-T10818: the sweep's judge input names the unposted gates", async () => {
  const judged: FixProgressInput[] = [];
  const rows: Record<string, unknown>[] = [
    { task_id: "W1-T1", step: "fix.dispatch", round_id: "r1", pr_number: 8, head_sha: "b".repeat(40), ci_failures: [{ check: "lint-plan" }] },
    { task_id: "W1-T1", step: "fix.done", round_id: "r1", pr_number: 8, head_sha: "b".repeat(40), pushed_head_sha: HEAD, fix_outcome: "FIXED", subtype: "success" },
  ];
  const deps: SweepDeps = {
    ledgerPath: "/unused/posted-gates-ledger", runId: "posted-gates-test", readLedger: () => rows,
    appendLine: (_path, row) => { rows.push(row); },
    fixProgressJudge: async (input) => { judged.push(input); return { verdict: "continue", reason: "fixture" }; },
    arm: () => {}, close: () => {}, escalate: () => {}, dispatchFix: () => {},
  };
  await runSweep([pr({ pendingRequiredChecks: [], judgePendingChecks: ["lint-plan"] })], deps, DEFAULT_SWEEP_POLICY);
  assert.deepEqual(judged[0]?.pendingChecks, ["lint-plan"]);
  assert.equal(judged[0]?.rounds.at(-1)?.redAfterPartial, true, "lint-plan's absence from the red is not read as a fix");
});

test("W1-T10818: a view moved to a new head drops the old head's unposted gates", async () => {
  const moved = "c".repeat(40);
  const failures = [{ name: "build", logTail: "red" }];
  const outcome = await adoptMovedFixHead(pr({ judgePendingChecks: ["lint-plan"] }), { headRefOid: moved },
    { unmetCriteria: [], ciFailures: failures }, {
      readPr: async () => ({ state: "open", head: { sha: moved }, mergeable_state: "clean" }),
      readRollup: async () => [done("build", "FAILURE")], readRequiredContexts: () => ["build"], readFailures: () => failures,
    });
  assert.ok("adopted" in outcome);
  assert.equal(outcome.adopted.judgePendingChecks, undefined);
});
