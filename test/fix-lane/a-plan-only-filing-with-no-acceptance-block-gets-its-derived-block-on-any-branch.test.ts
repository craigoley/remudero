import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { PlanFilingDiffAtHead } from "#src/lib/body-repair.js";
import { PARKED_PR_REMEDY_STEP, type ParkedPrHost } from "#src/lib/parked-pr-remedy.js";
import { installSpawnHelper, installedSpawnHelper, runDirect } from "#src/lib/spawn-helper.js";
import {
  DEFAULT_SWEEP_POLICY, MISSING_TASK_TRAILER_REPAIR_STEP, missingTaskTrailerRepairDecision, runSweep,
  type MissingTaskTrailerRepair, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { buildSweepEffects } from "#test/helpers/run-task-test.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @ts-expect-error The JavaScript census is outside the TypeScript project.
const { censusExpiringFixtures } = await import("#scripts/expiring-fixture-census.mjs") as {
  censusExpiringFixtures: (options: {
    files: string[]; readFile: (file: string) => string; now: number; thresholdDays: number;
  }) => { reported: unknown[]; alreadyExpired: unknown[] };
};

const NOW = Date.now();
const HEAD = "a".repeat(40);
const BODY = "File two tasks.\n";
const SHARD_DIR = "plan/tasks.d";
const filedIds = ["W1-T7001", "W1-T7002"];
const files = filedIds.map((id) => ({ path: `${SHARD_DIR}/${id}-fixture.yaml`, added: true, headText: `id: ${id}\n` }));
const criteria = filedIds.map((id, index) => ({
  claim: `the ${id} shard is filed`, proof: `grep: id: ${id} in ${files[index]!.path}`,
}));
const REPAIRED_BODY = `${BODY}\n## Acceptance\n${criteria.map(({ claim, proof }) => `- ${claim} | ${proof}`).join("\n")}\n`;
const diff = { kind: "read", files, shardDir: SHARD_DIR } satisfies PlanFilingDiffAtHead;

function filing(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 1082, prUrl: "https://github.com/owner/ops/pull/1082", taskId: undefined, headSha: HEAD,
    headRefName: "plan/file-two-tasks", isPlanFiling: true, introducedTaskIds: filedIds,
    changedFiles: files.map(({ path }) => path), body: BODY, autoMergeArmed: false, priorStrikes: 0,
    lastActivityAt: new Date(NOW).toISOString(), checksState: "green", reviewState: "failure",
    criteriaRecoverable: false, unmetCriteria: [], reviewSummary: "remudero-review: FAIL — no acceptance criteria to judge (fail closed)",
    ...over,
  };
}

function fixture(filingDiff?: PlanFilingDiffAtHead, over: Partial<SweepDeps> = {}) {
  const rows: Record<string, unknown>[] = [];
  const edits: MissingTaskTrailerRepair[] = [];
  const issues: string[] = [];
  const reads: string[] = [];
  const parkedPr: ParkedPrHost = {
    planFilingTarget: { owner: "owner", repo: "ops", checkoutDir: "/unused" },
    readTaskShard: async () => ({ outcome: "refused", reason: "task-absent" }),
    reserveTaskId: () => assert.fail("no task should be reserved"),
    landTaskFiles: async () => assert.fail("no task should be landed"),
    closePr: async () => assert.fail("the filing should stay open"),
  };
  const deps: SweepDeps = {
    ledgerPath: "/unused/w1-t15276", runId: "w1-t15276", now: () => NOW, readLedger: () => [...rows],
    appendLine: (_path, row) => { rows.push(row); }, arm: () => {}, close: () => {},
    dispatchFix: () => assert.fail("no code-fix worker should be dispatched"),
    escalate: (_pr, reason) => { issues.push(reason); }, parkedPr,
    repairMissingTaskTrailer: (_pr, repair) => { edits.push(repair); },
    ...(filingDiff === undefined ? {} : { readPlanFilingDiffAtHead: (pr: OpenPrView) => {
      reads.push(pr.headSha);
      return filingDiff;
    } }),
    ...over,
  };
  return {
    pass: (pr = filing(), passDeps: Partial<SweepDeps> = {}) => runSweep([pr], { ...deps, ...passDeps }, DEFAULT_SWEEP_POLICY), edits, issues, reads,
    repairs: () => rows.filter(({ step }) => step === MISSING_TASK_TRAILER_REPAIR_STEP),
    remedies: () => rows.filter(({ step }) => step === PARKED_PR_REMEDY_STEP),
    disposed: () => rows.filter(({ step }) => step === "sweep.disposed"),
  };
}

async function assertFilingBranches() {
  for (const headRefName of ["plan/file-two-tasks", "run-W1-T7001-1796321426617"]) {
    const pr = filing({ headRefName });
    assert.equal(missingTaskTrailerRepairDecision(pr).action, "stand-down");
    const baseline = fixture();
    await baseline.pass(pr);
    await baseline.pass(pr);
    assert.deepEqual(baseline.edits, []);
    assert.deepEqual(baseline.remedies().map(({ remedy, outcome }) => [remedy, outcome]),
      [["fix-on-pr", "taken"], ["fix-on-pr", "refused"]]);
    assert.equal(baseline.issues.length, 1);
    assert.match(baseline.issues[0]!, /Remedies tried: 1 x fix-on-pr/);

    const sweep = fixture(diff);
    await sweep.pass(pr);
    assert.deepEqual(sweep.reads, [HEAD]);
    assert.deepEqual(sweep.edits.map(({ repairedBody, refireEvent, rerunFailedJobs }) =>
      [repairedBody, refireEvent, rerunFailedJobs]), [[REPAIRED_BODY, "pull_request.edited", false]]);
    assert.deepEqual(sweep.repairs().map(({ pr_number, head_sha, filing_criteria, trailer }) =>
      [pr_number, head_sha, filing_criteria, trailer]), [[1082, HEAD, criteria, undefined]]);
    assert.deepEqual(sweep.remedies(), []);
    assert.deepEqual(sweep.issues, []);
  }
}

test("W1-T15276 criterion 1: a filed shard supplies its own criterion on either filing branch", assertFilingBranches);

test("W1-T16569: test/fix-lane/a-plan-only-filing-with-no-acceptance-block-gets-its-derived-block-on-any-branch.test.ts stays defused across 2026-12-17T12:00:00.000Z", async (t) => {
  const crossing = Date.parse("2026-12-17T12:00:00.000Z");
  const file = "test/fix-lane/a-plan-only-filing-with-no-acceptance-block-gets-its-derived-block-on-any-branch.test.ts";
  // @source-text-subject: the census judges date expressions in this fixture's actual source.
  const source = readFileSync(join(REPO_ROOT, file), "utf8");
  for (const now of [crossing - 1, crossing + 1, crossing + 400 * 86_400_000]) {
    await t.test(new Date(now).toISOString(), async (st) => {
      st.mock.timers.enable({ apis: ["Date"], now });
      const census = censusExpiringFixtures({
        files: [file], readFile: () => source, now, thresholdDays: DEFAULT_SWEEP_POLICY.staleDays,
      });
      assert.deepEqual(census.reported, [], "the fixture has no upcoming clock crossing");
      assert.deepEqual(census.alreadyExpired, [], "the fixture has no expired clock crossing");
      await assertFilingBranches();
    });
  }
});

test("W1-T15276 criterion 2: successive passes at the same head wait for the edited body's verdict", async () => {
  const sweep = fixture(diff);
  await sweep.pass(filing(), { repairAdmissionSurface: "light", actionable: () => false });
  assert.deepEqual(sweep.edits, []);
  assert.deepEqual(sweep.remedies(), []);
  await sweep.pass();
  await sweep.pass(filing(), { repairAdmissionSurface: "light", actionable: () => false });
  assert.match(String(sweep.disposed().at(-1)?.reason), /already repaired.*awaiting.*edited/);
  await sweep.pass(filing({ body: REPAIRED_BODY, priorReviewAttemptsForInput: 0,
    checksState: "red", redRequiredChecks: ["ci-gate", "acceptance-author-gate"], ciFailures: [
      { name: "acceptance-author-gate", logTail: "acceptance-author-gate: REFUSED (no-header) — missing Acceptance block" },
      { name: "remudero-review", logTail: "" },
    ] }));
  assert.deepEqual(sweep.edits.map(({ repairedBody }) => repairedBody), [REPAIRED_BODY]);
  assert.equal(sweep.repairs().length, 1);
  assert.deepEqual(sweep.reads, [HEAD, HEAD], "the pre-write passes read the diff, then the ledger supplies the wait");
  assert.deepEqual(sweep.remedies(), []);
  assert.deepEqual(sweep.issues, []);
  assert.match(String(sweep.disposed().at(-1)?.reason), /already repaired.*awaiting.*edited/);
  await sweep.pass(filing({ body: REPAIRED_BODY, priorReviewAttemptsForInput: 1 }));
  assert.equal(sweep.remedies().length, 1, "a fresh failure on the edited body follows the ordinary route");
});

test("W1-T15276 criterion 2: an independent CI failure keeps its ordinary plan remedy after the body edit", async () => {
  const pr = filing({
    body: REPAIRED_BODY, priorReviewAttemptsForInput: 0, checksState: "red",
    redRequiredChecks: ["ci-gate", "acceptance-author-gate", "lint-plan"],
    ciFailures: [
      { name: "acceptance-author-gate", logTail: "acceptance-author-gate: REFUSED (no-header) — missing Acceptance block" },
      { name: "lint-plan", logTail: "plan record failed lint" },
    ],
  });
  const baseline = fixture();
  const sweep = fixture(diff);
  await sweep.pass();
  for (let pass = 0; pass < 2; pass++) {
    await baseline.pass(pr);
    await sweep.pass(pr);
    const disposition = ({ disposition, reason }: Record<string, unknown>) => [disposition, reason];
    assert.deepEqual(disposition(sweep.disposed().at(-1)!), disposition(baseline.disposed().at(-1)!));
  }
  assert.equal(baseline.remedies().length, 2);
  assert.equal(baseline.issues.length, 1);
  assert.deepEqual(sweep.remedies(), baseline.remedies());
  assert.deepEqual(sweep.issues, baseline.issues);
  assert.deepEqual(sweep.edits.map(({ repairedBody }) => repairedBody), [REPAIRED_BODY]);
  assert.equal(sweep.repairs().length, 1);
});

test("a failed filing body write records its retry reason in the disposition", async () => {
  let attempts = 0;
  const sweep = fixture(diff, {
    repairMissingTaskTrailer: async () => {
      attempts++;
      if (attempts === 1) throw new Error("body update unavailable");
    },
  });
  await sweep.pass();
  assert.match(String(sweep.disposed().at(-1)?.reason), /body repair failed and will be retried: Error: body update unavailable/);
  assert.deepEqual(sweep.repairs(), []);
  assert.deepEqual(sweep.remedies(), []);
  assert.deepEqual(sweep.issues, []);

  await sweep.pass();
  assert.equal(attempts, 2);
  assert.equal(sweep.repairs().length, 1);
});

test("W1-T15276 criterion 3: unproven filings keep their route and a valid branch trailer still wins", async () => {
  const cases: Array<[OpenPrView, PlanFilingDiffAtHead]> = [
    [filing({ isPlanFiling: false, changedFiles: [files[0]!.path, "src/lib/example.ts"] }),
      { ...diff, files: [files[0]!, { path: "src/lib/example.ts", added: true }] }],
    [filing({ planFilingSource: "emitter-ledger", changedFiles: [files[0]!.path, "src/lib/example.ts"] }),
      { ...diff, files: [files[0]!, { path: "src/lib/example.ts", added: true }] }],
    [filing(), { ...diff, files: files.map((file) => ({ ...file, added: false })) }],
    [filing({ headRefName: "run-W1-T7001-1796321426617" }), { ...diff, files: [{ ...files[0]!, added: false }, files[1]!] }],
    [filing(), { kind: "unreadable", reason: "head blob unavailable" }],
    [filing({ reviewSummary: "remudero-review: FAIL — task id collision" }), diff],
    [filing({ body: REPAIRED_BODY }), diff],
    [filing({ body: `${BODY}\nRemudero-Task: W1-T7003\n`, taskId: "W1-T7003", criteriaRecoverable: true }), diff],
  ];
  for (const [pr, observed] of cases) {
    const baseline = fixture();
    const sweep = fixture(observed);
    await baseline.pass(pr);
    await sweep.pass(pr);
    assert.deepEqual(sweep.edits, []);
    assert.deepEqual(sweep.disposed(), baseline.disposed());
    assert.deepEqual(sweep.remedies(), baseline.remedies());
    assert.deepEqual(sweep.issues, baseline.issues);
  }

  const pr = filing({ isPlanFiling: false, headRefName: "run-W1-T7003-1796321426617", taskId: "W1-T7003",
    taskExistsOnMain: true, criteriaRecoverable: true });
  const baseline = fixture(undefined, { parkedPr: undefined });
  const sweep = fixture(diff, { parkedPr: undefined });
  await baseline.pass(pr);
  await sweep.pass(pr);
  assert.equal(baseline.edits[0]?.trailer, "Remudero-Task: W1-T7003");
  assert.deepEqual(sweep.edits, baseline.edits);
  assert.deepEqual(sweep.repairs(), baseline.repairs());
  assert.deepEqual(sweep.reads, []);
});

test("the sweep entrypoint reads the filing head from the target repository and guards its body write", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "sweep-plan-filing");
  const checkout = join(root, "repos", "ops");
  mkdirSync(dirname(checkout), { recursive: true });
  const { origin } = originWithClone(checkout, { scope: t });
  const author = gitRepo({ scope: t, cloneFrom: origin.dir });
  mkdirSync(join(author.dir, SHARD_DIR), { recursive: true });
  for (const file of files) writeFileSync(join(author.dir, file.path), file.headText);
  author.git("add", SHARD_DIR);
  author.git("commit", "--quiet", "-m", "chore(plan): file tasks");
  const headSha = author.git("rev-parse", "HEAD");
  author.git("push", "--quiet", "origin", "HEAD:refs/heads/plan/file-two-tasks");

  const previousHelper = installedSpawnHelper();
  installSpawnHelper({ pid: undefined, unhealthy: () => undefined, run: (request) => runDirect(request),
    stop: () => {}, noteDirect: () => {} });
  t.after(() => installSpawnHelper(previousHelper));

  const pr = filing({ headSha });
  const writes: string[] = [];
  let live = { head: { sha: headSha }, state: "open", body: "an operator edited the body" };
  const effects = buildSweepEffects({
    config: { root } as Parameters<typeof buildSweepEffects>[0]["config"], owner: "owner", repo: "ops",
    localRepoName: "remudero", ledgerPath: join(root, "unused.ndjson"), runId: "w1-t15276",
    plan: { tasks: [], byId: new Map() } as Parameters<typeof buildSweepEffects>[0]["plan"], log: () => {},
    readJsonImpl: async (args) => { assert.deepEqual(args, ["api", "repos/owner/ops/pulls/1082"]); return live; },
    updatePrBodyImpl: async (url, body) => { assert.equal(url, pr.prUrl); writes.push(body); },
  });
  assert.ok("readPlanFilingDiffAtHead" in effects && typeof effects.readPlanFilingDiffAtHead === "function");
  const readDiff = effects.readPlanFilingDiffAtHead as NonNullable<SweepDeps["readPlanFilingDiffAtHead"]>;
  assert.deepEqual(await readDiff(pr), diff);
  const sweep = fixture(undefined, { readPlanFilingDiffAtHead: readDiff, repairMissingTaskTrailer: effects.repairMissingTaskTrailer });
  await sweep.pass(pr);
  assert.deepEqual(writes, []);
  assert.deepEqual(sweep.repairs(), []);
  live = { ...live, body: pr.body! };
  await sweep.pass(pr);
  assert.deepEqual(writes, [REPAIRED_BODY]);
  assert.equal(sweep.repairs().length, 1);
  assert.deepEqual(sweep.remedies(), []);
});
