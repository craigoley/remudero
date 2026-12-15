import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// Namespace imports: at the merge base the W1-T16871 seam does not exist, and a named import would fail the file at load.
import * as review from "#src/lib/review.js";
import * as reviewCommand from "#src/cli/commands/review.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// W1-T14998: an escalation files in the host's escalation repository; the gh fixture answers for it. The target is this
// repository, whose suite registry the `unit test:` proofs below resolve against.
process.env.RMD_ESCALATION_REPOSITORY ??= "craigoley/remudero";

// W1-T16871 — 2026-12-13: an operator's `rmd review` on the Mac ran a core PR's proofs over a script using GNU `stat -c`
// and `sha256sum`; both failed on macOS, Linux CI ran them green, and the Mac posted remudero-review=failure.
const PR = "https://github.com/craigoley/remudero/pull/1";
const RUN = "review-PR1-mac-hand-review";
const CODE = "e".repeat(40);
const DIFF = "diff --git a/changed.ts b/changed.ts\n+++ b/changed.ts\n@@ -0,0 +1 @@\n+export const changed = true;\n";
// Unit-test proofs, as on #22198: each runs in a proof child, so the judge records whether that child was sandboxed.
const HOST_FAILED = { claim: "both copies left the host", proof: "unit test: test/host-copies.test.ts" };
const PASSING = { claim: "changed exists", proof: "unit test: test/changed.test.ts" };
const PROSE = { claim: "the change is documented", proof: "the operator guide names the change" };
// A class-(a) finding, which classifyDowngrade classifies, so the run reaches publication rather than asking again.
const DOWNGRADE = "(a) the export is never read by any caller";

type Sandbox = "darwin-unsandboxed" | "linux-unsandboxed" | "enforced";
type Criterion = { claim: string; proof: string };

interface Scenario {
  platform: NodeJS.Platform;
  sandbox: Sandbox;
  criteria: Criterion[];
  verdicts: Array<"PASS" | "FAIL">;
  /** False: the deterministic floor alone. Default true, the semantic review `rmd review` runs. */
  reviewer?: boolean;
}

/** The sandbox status the proof runner pins for the process, as {@link review.probeProofSandbox} reports it per host. */
function pinSandbox(t: TestContext, sandbox: Sandbox): void {
  if (sandbox === "darwin-unsandboxed") review.setProofSandboxForTests(review.probeProofSandbox("darwin"));
  else if (sandbox === "linux-unsandboxed") {
    review.setProofSandboxForTests(review.probeProofSandbox("linux", (() => {
      throw Object.assign(new Error("bwrap failed"), { stderr: "bwrap: setting up uid map: Permission denied\n" });
    }) as never));
  } else {
    // An enforced sandbox: a stand-in for bwrap that drops its own argv up to `--` and runs the proof in `--chdir`.
    const dir = ownedFixtureDir(t, "unsandboxed-fail-bwrap").dir;
    const binary = join(dir, "bwrap");
    writeFileSync(binary, "#!/bin/sh\nwhile [ \"$1\" != \"--\" ]; do\n  if [ \"$1\" = \"--chdir\" ]; then cd \"$2\" || exit 1; shift; fi\n" +
      "  shift\ndone\nshift\nexec \"$@\"\n");
    chmodSync(binary, 0o755);
    review.setProofSandboxForTests({ mode: "bwrap", binary });
  }
  t.after(() => review.setProofSandboxForTests());
}

function reviewFixtureHost(head: string): reviewCommand.ReviewCommandHost {
  const unrelated = (): never => { throw new Error("unexpected unrelated orchestration port"); };
  return {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: value => typeof value === "string" ? value : undefined, attributeWorkerStreamEvent: unrelated,
    ledgeredNonDispatchSpawn: unrelated, lintPlanForReview: unrelated, liveWorkerRunIds: new Set(), materializeReviewWorktree: unrelated,
    readHeadShaRest: () => head, readMainPlanTreeSha: unrelated,
    realDeps: () => ({ reviewWorktree: { fetch: unrelated } }) as unknown as ReturnType<reviewCommand.ReviewCommandHost["realDeps"]>,
    reviewPostedDescription: verdict => verdict.summary, reviewWorkerLockId: runId => runId,
    reviewerClockBoundMs: override => override!, reviewSubjectGit: unrelated,
  };
}

function reviewerSays(text: string): Awaited<ReturnType<NonNullable<Parameters<typeof reviewCommand.runReview>[1]["reviewerSpawnWorker"]>>> {
  return {
    sessionId: "unsandboxed-fail", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
    exit: { kind: "exit", code: 0 }, permissionDenials: [], childEnvKeys: [], model: "sonnet", provider: "codex", servedModel: "fixture",
    effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  };
}

/** One review of a PR head through runReview: the real proof runner and judge, a scripted reviewer and a gh fixture. */
async function driveReview(t: TestContext, scenario: Scenario) {
  pinSandbox(t, scenario.sandbox);
  const fixture = gitRepo({ scope: t, kind: "unsandboxed-fail" });
  const root = fixture.dir;
  writeFileSync(join(root, "changed.ts"), "export const changed = true;\n");
  writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
  mkdirSync(join(root, "test/setup"), { recursive: true });
  writeFileSync(join(root, "test/setup/tmp-hygiene.ts"), "export {};\n");
  writeFileSync(join(root, "test/changed.test.ts"), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n" +
    "import { existsSync } from 'node:fs';\n" +
    "test('changed exists', () => assert.ok(existsSync(new URL('../changed.ts', import.meta.url))));\n");
  // The proof fails the way a GNU-only script fails on macOS; it fails on every host here, so the fixture is deterministic.
  writeFileSync(join(root, "test/host-copies.test.ts"), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n" +
    "test('both copies left the host', () => assert.fail('stat: illegal option -- c; both copies left the host'));\n");
  fixture.git("add", "changed.ts", "package.json", "test");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
  fixture.git("commit", "-qm", "changed");
  const head = fixture.git("rev-parse", "HEAD");
  const report = "changed";
  // The claim this run posted at its start, as postReviewPending writes it.
  const statuses = [{ id: 1, context: "remudero-review", state: "pending", description: `remudero-review: review in progress (owned by run ${RUN})` }];
  const shim = ghShim([
    { when: `commits/${head}/statuses?per_page`, stdout: JSON.stringify(statuses) },
    { when: "pulls/1/reviews?per_page", stdout: "[]" },
    { when: "pulls/1/reviews", stdout: "{}" },
    { when: "issues?labels=", stdout: "[]" },
    { when: "issue create", stdout: "https://github.com/craigoley/remudero/issues/77\n" },
    { when: "pulls/1", stdout: JSON.stringify({ number: 1, html_url: PR, state: "open", merged_at: null, head: { ref: "b", sha: head } }) },
    { when: "pr diff", stdout: DIFF },
    { when: "pr view", stdout: '{"state":"OPEN"}' },
    { when: "/status", stdout: '{"statuses":[]}' },
    { when: "api ", stdout: "{}" },
  ], { kind: "unsandboxed-fail" });
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
  t.after(() => {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    rmSync(shim.dir, { recursive: true, force: true });
  });
  const ledgerPath = join(root, "ledger.ndjson");
  const arms: string[] = [];
  const disarms: string[] = [];
  const said: string[] = [];
  const lines = scenario.verdicts.map((verdict, i) =>
    `REVIEW_VERDICT ${i + 1}: ${verdict} ${verdict === "PASS" ? "(the proof shows the claim)" : DOWNGRADE}`);
  const verdict = await withLiveWritesAllowed(() => reviewCommand.runReview(reviewFixtureHost(head), {
    owner: "craigoley", repo: "remudero", prUrl: PR,
    task: { id: "W1-T16871", files: ["changed.ts"], acceptance: scenario.criteria },
    report, settingsFile: join(root, "settings.json"), config: { root, claudeBin: "/unused" },
    log: (step: string, extra: Record<string, unknown> = {}) => appendLedger(ledgerPath, { run_id: RUN, task_id: "W1-T16871", step, ...extra }),
    say: (line: string) => { said.push(line); }, account: (worker: unknown) => worker, spawnReviewer: scenario.reviewer !== false, readReviewReuseFacts: () => undefined,
    reviewerSpawnWorker: async () => reviewerSays(lines.join("\n")),
    reviewerMount: { model: "sonnet", effort: "high", maxTurns: 10, contextBudget: 120_000 }, reviewerClockBoundMs: 120_000,
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" }),
    headCheckoutDir: root, ledgerPath, runId: RUN, platform: scenario.platform,
    disarm: (url: string) => { disarms.push(url); return "not-armed"; },
    arm: (url: string) => { arms.push(url); return { armed: false, reason: "fixture" }; },
  } as never));
  const posts = shim.calls().filter(call => call.includes(`statuses/${head}`) && call.includes("state="));
  const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  return { verdict, posts, rows, arms, disarms, said, head };
}

type Driven = Awaited<ReturnType<typeof driveReview>>;

/** The statuses this run posted after its own start claim. */
const verdictPosts = (result: Driven): string[] => result.posts.filter(call => !call.includes(`review in progress (owned by run ${RUN})`));

/** The verdict reached GitHub as the run computed it, and a refusing verdict withdrew the arm as it does on origin/main. */
function assertPosted(result: Driven, state: "failure" | "success") {
  assert.equal(result.verdict.verdictWithheld, undefined, `the verdict is not withheld: ${result.said.join("\n")}`);
  assert.equal(result.verdict.state, state);
  assert.ok(verdictPosts(result).some(call => call.includes(`state=${state}`)), `remudero-review=${state} is posted: ${result.posts.join("\n")}`);
  assert.ok(result.rows.some(row => row.step === "review.posted" && row.state === state), "the posted verdict is on the ledger");
  assert.equal(result.rows.some(row => row.step === "review.post_refused"), false, "nothing is refused");
  if (state === "failure") assert.ok(result.disarms.length > 0, "a FAIL withdraws the auto-merge arm");
}

/** Nothing reaches GitHub after the run's start claim, the arm is left as it was, and the run names the verdict and host. */
function assertWithheld(result: Driven, platform: string, failed: number) {
  assert.equal(result.verdict.state, "failure", "the computed verdict is a FAIL");
  assert.deepEqual(verdictPosts(result), [], "no remudero-review verdict or replacement status is published");
  assert.deepEqual(result.disarms, [], "the early auto-merge arm is not withdrawn");
  assert.deepEqual(result.arms, [], "nothing is armed");
  assert.equal(result.rows.some(row => row.step === "review.posted"), false, "no posted verdict is recorded");
  const reason = new RegExp(`^FAIL not posted from this ${platform} host: ${failed} unmet criterion proof\\(s\\) failed outside the proof sandbox`);
  assert.match(result.verdict.verdictWithheld ?? "", reason);
  assert.ok(result.said.some(line => line.includes("verdict WITHHELD") && reason.test(line.split(" — ")[1] ?? "")), result.said.join("\n"));
  const refused = result.rows.find(row => row.step === "review.post_refused");
  assert.ok(refused, "the withheld verdict is recorded as a refused post, which settles this run's claim");
  assert.equal(refused.attempted_state, "failure");
  assert.equal(refused.host_platform, platform);
  assert.match(String(refused.proof_sandbox_degraded), new RegExp(`this ${platform} host`));
  assert.equal(refused.reason, result.verdict.verdictWithheld);
  assert.equal(refused.head_sha, result.head);
  assert.ok(result.rows.some(row => row.step === "review.replay_input" && (row.input as Record<string, unknown>)?.publication_refusal ===
    reviewCommand.UNSANDBOXED_PROOF_FAIL_REFUSAL), "the replay corpus records the refusal");
}

test("W1-T16871 criterion 1: a semantic FAIL on a macOS host resting on a proof that failed unsandboxed is withheld, not posted", async t => {
  const result = await driveReview(t, { platform: "darwin", sandbox: "darwin-unsandboxed", criteria: [HOST_FAILED], verdicts: ["FAIL"] });
  // The production input of #22198's review: the proof ran in a child outside the sandbox, failed, and the verdict is a FAIL.
  assert.equal(result.verdict.criteria[0]?.proof_exec, "executed_fail");
  assert.equal(result.verdict.criteria[0]?.met, false);
  assertWithheld(result, "darwin", 1);
});

test("W1-T16871 criterion 1: a deterministic-floor FAIL off Linux resting on a proof that failed unsandboxed is withheld", async t => {
  const result = await driveReview(t, { platform: "darwin", sandbox: "darwin-unsandboxed", criteria: [HOST_FAILED], verdicts: [],
    reviewer: false });
  assert.match(result.verdict.proofSandboxDegraded ?? "", /bwrap is Linux-only; this darwin host/);
  assert.equal(result.verdict.criteria[0]?.proof_exec, "executed_fail");
  assertWithheld(result, "darwin", 1);
});

test("W1-T16871 criterion 1: a FAIL off Linux whose unmet criteria mix a semantic finding with a failed proof is withheld", async t => {
  const result = await driveReview(t, { platform: "darwin", sandbox: "darwin-unsandboxed",
    criteria: [PASSING, HOST_FAILED], verdicts: ["FAIL", "FAIL"] });
  assert.deepEqual(result.verdict.criteria.map(c => c.proof_exec), ["executed_pass", "executed_fail"]);
  assertWithheld(result, "darwin", 1);
});

test("W1-T16871 criterion 2: a FAIL off Linux whose unmet criteria rest on proofs that passed or did not execute is posted", async t => {
  await t.test("a semantic finding over a proof that passed unsandboxed", async st => {
    const result = await driveReview(st, { platform: "darwin", sandbox: "darwin-unsandboxed", criteria: [PASSING], verdicts: ["FAIL"] });
    assert.equal(result.verdict.criteria[0]?.proof_exec, "executed_pass");
    assertPosted(result, "failure");
  });
  await t.test("a semantic finding beside a proof that did not execute", async st => {
    const result = await driveReview(st, { platform: "darwin", sandbox: "darwin-unsandboxed",
      criteria: [PASSING, PROSE], verdicts: ["FAIL", "FAIL"] });
    assert.deepEqual(result.verdict.criteria.map(c => c.proof_exec), ["executed_pass", "not_executable"]);
    assertPosted(result, "failure");
  });
});

test("W1-T16871 criterion 2: on Linux a FAIL resting on a proof that failed unsandboxed is posted exactly as on origin/main", async t => {
  await t.test("semantic", async st => {
    const result = await driveReview(st, { platform: "linux", sandbox: "linux-unsandboxed", criteria: [HOST_FAILED], verdicts: ["FAIL"] });
    assert.equal(result.verdict.criteria[0]?.proof_exec, "executed_fail");
    assertPosted(result, "failure");
  });
  await t.test("deterministic floor", async st => {
    const result = await driveReview(st, { platform: "linux", sandbox: "linux-unsandboxed", criteria: [HOST_FAILED], verdicts: [],
      reviewer: false });
    assert.match(result.verdict.proofSandboxDegraded ?? "", /bwrap cannot start on this Linux host/);
    assert.equal(result.verdict.criteria[0]?.proof_exec, "executed_fail");
    assertPosted(result, "failure");
  });
});

test("W1-T16871 criterion 3: a PASS off Linux over proofs that ran unsandboxed is posted exactly as on origin/main", async t => {
  const result = await driveReview(t, { platform: "darwin", sandbox: "darwin-unsandboxed", criteria: [PASSING], verdicts: ["PASS"] });
  assert.equal(result.verdict.criteria[0]?.proof_exec, "executed_pass");
  assertPosted(result, "success");
  assert.equal(result.arms.length, 1, "the arm path runs as it does today");
});

test("W1-T16871 criterion 3: a CAPPED FAIL off Linux with no failed proof is posted exactly as on origin/main", async t => {
  const result = await driveReview(t, { platform: "darwin", sandbox: "darwin-unsandboxed", criteria: [PROSE], verdicts: ["FAIL"] });
  assert.equal(result.verdict.capped, true, "no proof executed, so the verdict is capped");
  assert.equal(result.verdict.criteria[0]?.proof_exec, "not_executable");
  assertPosted(result, "failure");
});

test("W1-T16871 criterion 3: a FAIL off Linux reached with the proof sandbox enforced is posted exactly as on origin/main", async t => {
  await t.test("semantic", async st => {
    const result = await driveReview(st, { platform: "darwin", sandbox: "enforced", criteria: [HOST_FAILED], verdicts: ["FAIL"] });
    assert.equal(result.verdict.criteria[0]?.proof_exec, "executed_fail");
    assertPosted(result, "failure");
  });
  await t.test("deterministic floor", async st => {
    const result = await driveReview(st, { platform: "darwin", sandbox: "enforced", criteria: [HOST_FAILED], verdicts: [], reviewer: false });
    assert.equal(result.verdict.proofSandboxDegraded, undefined, "the proof ran inside the sandbox");
    assert.equal(result.verdict.criteria[0]?.proof_exec, "executed_fail");
    assertPosted(result, "failure");
  });
});

test("W1-T16871 criterion 3: the withhold reads only a FAIL, a degraded sandbox, a non-Linux host and a failed unmet proof", () => {
  const failed = { claim: "c", proof: "grep: x in y", met: false, reason: "proof executed and FAILED", proof_exec: "executed_fail" as const };
  const degraded = "bwrap is Linux-only; this darwin host ran the proof with a throwaway HOME and the env allowlist only";
  const withheld = reviewCommand.unsandboxedProofFailWithheld;
  assert.match(withheld({ state: "failure", criteria: [failed], proofSandboxDegraded: degraded }, "darwin") ?? "", /darwin host/);
  assert.match(withheld({ state: "failure", criteria: [failed], proofSandboxDegraded: degraded }, "win32") ?? "", /win32 host/);
  assert.equal(withheld({ state: "failure", criteria: [failed], proofSandboxDegraded: degraded }, "linux"), undefined, "Linux");
  assert.equal(withheld({ state: "failure", criteria: [failed] }, "darwin"), undefined, "an enforced sandbox");
  assert.equal(withheld({ state: "success", criteria: [{ ...failed, met: true }], proofSandboxDegraded: degraded }, "darwin"), undefined, "a PASS");
  assert.equal(withheld({ state: "pending", criteria: [failed], proofSandboxDegraded: degraded }, "darwin"), undefined, "a hold");
  assert.equal(withheld({ state: "failure", criteria: [{ ...failed, proof_exec: "executed_pass" }], proofSandboxDegraded: degraded }, "darwin"),
    undefined, "a semantic finding");
});
