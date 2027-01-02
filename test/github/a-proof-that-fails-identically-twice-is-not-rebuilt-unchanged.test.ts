// W1-T17685. From 2026-12-13 to 12-21, 31 of 94 refused PR opens were a rebuild that met the refusal its task had just
// met, on the same proof: any unrelated merge released the hold. These cases drive the REAL status projection over ledger
// rows, and two REAL runs of one task against a local origin with the first run's rows already in a rotated archive.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import type { Config } from "#src/lib/config.js";
import { preDispatchContractRevision } from "#src/lib/dispatch-repair.js";
import type { EscalateDeps, IssueGateway } from "#src/lib/escalate.js";
import { triageEscalation } from "#src/lib/escalation-triage.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { loadPlan, type Task } from "#src/lib/plan.js";
import { previousRefusedOpen, PrOpenRefusedError, recordRefusedPrOpen } from "#src/lib/pr-open.js";
import { deriveStatus, type GitHub, type StatusProjection } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { spawnWorker, WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runTask } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;

const TASK_ID = "W1-T9917685";
const PROOF = "grep: Rows examined: 31 in docs/audits/count.md";
const T0 = Date.parse("2026-12-18T12:00:00.000Z");
const HOUR = 3_600_000;
const at = (hours: number): string => new Date(T0 + hours * HOUR).toISOString();

const task = (title = "a fixture task"): Task => ({
  id: TASK_ID, title, repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "high", status: "queued", attempts: 0,
}) as unknown as Task;
const REVISION = preDispatchContractRevision(task());

const NO_GITHUB: GitHub = {
  prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined,
};

/** One run whose PR open was refused, with the block row the daemon writes for it. */
function refusedRun(hours: number, run: string, over: Row = {}, revision: string | null = REVISION): Row[] {
  const common = { task_id: TASK_ID, run_id: run };
  const seen = revision === null ? {} : { pre_dispatch_contract_revision: revision };
  return [
    { ts: at(hours), ...common, step: "run.start" },
    { ts: at(hours + 0.01), ...common, step: "pr.open_refused", refusal_class: "branch-gap", proof: PROOF, ...seen, ...over },
    { ts: at(hours + 0.02), ...common, step: "verdict", verdict: "failed", stage: "pr_open.refused", ...seen },
    { ts: at(hours + 0.03), task_id: "DAEMON", task: TASK_ID, run_id: run, step: "dispatch.blocked_independent", verdict: "failed" },
  ];
}
const handedOffRun = (hours: number, run: string, over: Row = {}): Row[] => [
  { ts: at(hours), task_id: TASK_ID, run_id: run, step: "run.start" },
  { ts: at(hours + 0.01), task_id: TASK_ID, run_id: run, step: "verdict", verdict: "handed_off", reason: "freshness_yield", ...over },
];
const mergedElsewhere = (hours: number): Row =>
  ({ ts: at(hours), task_id: "W1-T8000", step: "verdict.merged", pr_url: "https://github.com/o/r/pull/1" });

const project = (rows: Row[], hours: number, t = task()): StatusProjection => deriveStatus(t, {
  ledgerPath: "/tmp/does-not-exist/ledger.ndjson", github: NO_GITHUB, readLedger: () => rows,
  readCreditStore: () => ({}), writeCreditStore: () => {}, now: () => T0 + hours * HOUR,
});

test("W1-T17685 a second identical PR-open refusal holds the task until its contract changes", () => {
  const rows = [...refusedRun(0, "r1"), ...refusedRun(5, "r2"), mergedElsewhere(6)];
  const held = project(rows, 500);
  assert.equal(held.status, "blocked");
  assert.equal(held.independentFailureBlocked, true, "a merge is no evidence that this proof can pass");
  assert.equal(held.independentFailureHold, "identical-refusal");
  assert.equal(held.independentBlockRelease, undefined);
  assert.equal(held.independentFailureRetryAtMs, undefined, "no clock lifts it");

  const revised = project(rows, 500, task("a fixture task, with its proof corrected"));
  assert.equal(revised.independentFailureBlocked, undefined);
  assert.equal(revised.independentFailureHold, undefined);
  assert.equal(revised.independentBlockRelease?.evidence, "contract_revised");
  assert.equal(revised.independentBlockRelease?.blockingRunId, "r2");
});

test("W1-T20722 a corrected record frees the task after its run's verdict has left the live log", () => {
  const rows = [...refusedRun(0, "r1"), ...refusedRun(5, "r2")].filter((row) => row.step !== "verdict");
  const unchanged = project(rows, 500);
  assert.equal(unchanged.independentFailureBlocked, true, "the same record still meets the same refusal");
  assert.equal(unchanged.independentFailureHold, "identical-refusal");

  const revised = project(rows, 500, task("a fixture task, with its proof corrected"));
  assert.equal(revised.independentFailureBlocked, undefined);
  assert.equal(revised.independentBlockRelease?.evidence, "contract_revised");
  assert.equal(revised.independentBlockRelease?.blockingRunId, "r2");
});

test("W1-T17685 a handed-off run does not reset the failure streak", () => {
  const second = refusedRun(9, "r3", { proof: "grep: another in docs/audits/count.md" });
  const cut = project([...refusedRun(0, "r1"), ...handedOffRun(5, "r2"), ...second, mergedElsewhere(10)], 500);
  assert.equal(cut.independentBlockRelease?.latchCount, 2);
  assert.equal(cut.independentBlockRelease?.backoffMs, 2 * HOUR);
});

test("W1-T17685 a first refusal or a changed proof is released by a merge as before", async () => {
  const released = (rows: Row[]): StatusProjection => {
    const p = project([...rows, mergedElsewhere(20)], 500);
    assert.equal(p.independentBlockRelease?.evidence, "main_moved");
    assert.equal(p.independentFailureHold, undefined);
    return p;
  };
  const first = refusedRun(0, "r1");
  released(first);
  released([...first, ...first]); // a rotated ledger can carry one run's rows twice
  released([...first, ...refusedRun(5, "r2", { proof: "unit test: another" })]);
  released([...first, ...refusedRun(5, "r2", { refusal_class: "stale-proof" })]);
  released([...refusedRun(0, "r1", {}, "pre-dispatch-v1:older"), ...refusedRun(5, "r2")]);
  released([...refusedRun(0, "r1", {}, null), ...refusedRun(5, "r2", {}, null)]);
  released([...refusedRun(0, "r1", { runner_config_digest: "a" }), ...refusedRun(5, "r2", { runner_config_digest: "b" })]);
  // A proof that could not be run says nothing about the record, however often it happens.
  released([...refusedRun(0, "r1", { proof_exec: "exec_error" }), ...refusedRun(5, "r2", { proof_exec: "exec_error" })]);

  const opened = { ts: at(5.005), task_id: TASK_ID, run_id: "r2", step: "pr.opened" };
  const [start, handedOff] = handedOffRun(5, "r2");
  const other = refusedRun(9, "r3", { proof: "unit test: another" });
  assert.equal(released([...first, start!, opened, handedOff!, ...other]).independentBlockRelease?.latchCount, 1);
  assert.equal(released([...first, ...handedOffRun(5, "r2", { pr_url: "https://github.com/o/r/pull/2" }), ...other])
    .independentBlockRelease?.latchCount, 1, "a run that opened a PR resets the streak");

  // The refusal record: a first branch-gap refusal pages nobody.
  const steps: string[] = [];
  const err = new PrOpenRefusedError("branch-gap", "no", undefined, undefined, undefined, { proof: PROOF, status: 1, detail: "no match" });
  assert.equal(recordRefusedPrOpen(err, { taskId: TASK_ID, branch: "b", headSha: "c", contractRevision: REVISION },
    (step) => steps.push(step), {} as EscalateDeps), null);
  assert.deepEqual(steps, ["pr.open_refused"]);
  assert.equal(await previousRefusedOpen(join(tmpdir(), "no-such-state", "ledger.ndjson"), TASK_ID), undefined);
});

test("W1-T18677 the page for a second refusal says what voids the finished build", () => {
  const pages: string[] = [];
  const issues = { create: (_title: string, body: string) => (pages.push(body), "https://example.invalid/issues/1"), listOpen: () => [], ensureLabel: () => true };
  const err = new PrOpenRefusedError("branch-gap", "no", undefined, undefined, undefined, { proof: PROOF, status: 1, detail: "no match" });
  const previousRefusal = { refusal_class: "branch-gap", proof: PROOF, pre_dispatch_contract_revision: REVISION, branch: "a" };
  recordRefusedPrOpen(err, { taskId: TASK_ID, branch: "b", headSha: "c", contractRevision: REVISION, previousRefusal },
    () => {}, { issues, ledgerPath: join(tmpdir(), "unused-ledger.ndjson"), runId: "r2" } as unknown as EscalateDeps);
  assert.equal(pages.length, 1);
  assert.match(pages[0]!, /finished build is kept .*a changed title or claim voids it/);
});

const workerResult = (text: string): WorkerResult => ({
  sessionId: "s", costUsd: 0.02, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
  permissionDenials: [], childEnvKeys: [], model: "test", effort: "test",
  tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
});

/** A task root whose plan files PROOF, a local origin, and one real run per call. The PR opener's proof runner is the only fake verdict. */
function runner(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}refused-twice-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const planPath = join(root, "tasks.yaml");
  const plan = [`- id: ${TASK_ID}`, "  title: a fixture task", "  repo: remudero", "  type: implement", "  verify: auto", "  risk: medium",
    "  files: [README.md]", "  origin: test", "  status: queued", "  acceptance:", "    - claim: the count is recorded",
    `      proof: "${PROOF}"`, ""].join("\n");
  writeFileSync(planPath, plan);
  const origin = gitRepo({ bare: true, kind: "refused-twice-origin", scope: t });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "refused-twice-seed", scope: t });
  mkdirSync(join(seed.dir, "plan"), { recursive: true });
  writeFileSync(join(seed.dir, "README.md"), "seed\n");
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"), plan);
  seed.git("add", "-A");
  seed.git("commit", "-q", "-m", "seed");
  seed.git("push", "-q", "origin", "main");
  const repoDir = join(root, "repos", "remudero");
  mkdirSync(join(root, "repos"), { recursive: true });
  execFileSync("git", ["clone", "-q", origin.dir, repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "fixture@remudero.invalid"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "remudero test fixture"]);

  const pages: Array<{ title: string; body: string }> = [];
  const issues: IssueGateway = {
    create: (title, body) => (pages.push({ title, body }), "https://github.com/acme/remudero/issues/7"),
    listOpen: () => [], ensureLabel: () => true,
  };
  let calls = 0; // the second run reuses the first one's recon, so only the first call is one
  const spawn = (async (args: { cwd: string }) => {
    calls += 1;
    if (calls === 1) return workerResult("RECON REPORT\nOBSERVED: fixture\n");
    writeFileSync(join(args.cwd, "README.md"), `seed\nbuild ${calls}\n`);
    execFileSync("git", ["-C", args.cwd, "-c", "user.email=w@remudero.invalid", "-c", "user.name=w", "commit", "-qam", `fix: the change\n\nRemudero-Task: ${TASK_ID}`]);
    execFileSync("git", ["-C", args.cwd, "push", "-q", "origin", "HEAD"]);
    return workerResult("REPORT\ncommitted, no PR opened\n");
  }) as unknown as typeof spawnWorker;
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const run = () => withLiveWritesAllowed(() => runTask(TASK_ID, {
    skipGitSync: true, owner: "acme", planPath, config: { claudeBin: "/bin/true", root, installRoot: process.cwd() } as Config,
    github: NO_GITHUB, spawn, otherOpenPrReader: async () => [], prOpenRefusalIssues: issues,
    containmentExec: (token) => Promise.resolve({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: () => Promise.resolve({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    prOpenProofRunner: async () => ({ status: 1, stdout: "verdict:    fail\ncause:      grep finds no match" }),
    prCreateExec: () => assert.fail("a refused build opens no PR"),
  }));
  const rows = (): Row[] => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  return { root, planPath, ledgerPath, pages, run, rows };
}

test("W1-T17685 a second identical PR-open refusal escalates for a proof amendment", async (t) => {
  const { root, planPath, ledgerPath, pages, run, rows } = runner(t);
  assert.equal((await run()).verdict, "failed");
  assert.equal(pages.length, 0, "the first refusal pages nobody");
  const first = rows();
  // Repeats land hours apart, so the first refusal is in a rotated archive by the time the second one lands.
  writeFileSync(join(root, "state", "ledger.2026-12-18T12-00-00-000Z.ndjson.gz"), gzipSync(readFileSync(ledgerPath)));
  writeFileSync(ledgerPath, "");

  assert.equal((await run()).verdict, "failed");
  assert.equal(pages.length, 1, "the second one pages once");
  const { title, body } = pages[0]!;
  assert.ok(title.includes(PROOF) && title.includes("grep finds no match"), title);
  assert.match(body, /amend-proof/);
  const second = rows();
  const refused = [...first, ...second].filter((row) => row.step === "pr.open_refused");
  assert.equal(refused.length, 2);
  const revision = preDispatchContractRevision(loadPlan(planPath).byId.get(TASK_ID)!);
  for (const row of [...refused, ...[...first, ...second].filter((r) => r.step === "verdict")]) {
    assert.equal(row.pre_dispatch_contract_revision, revision, `${String(row.step)} names the record it was judged against`);
  }

  const outcome = triageEscalation({ class: "BLOCKED", taskId: TASK_ID, summary: title, detail: body, recommendation: "amend-proof" });
  assert.equal(outcome.kind === "auto_resolve" ? outcome.action : undefined, "plan_amendment_pr");
  assert.equal(outcome.decidedBy, "rule");

  // The rows the two runs really wrote hold the task, through a merge, until its record changes.
  const blockedRow = { ts: String(second.at(-1)!.ts), task_id: "DAEMON", task: TASK_ID, run_id: second.at(-1)!.run_id, step: "dispatch.blocked_independent", verdict: "failed" };
  const later = Date.parse(blockedRow.ts) + 100 * HOUR;
  const merge = { ts: new Date(later - HOUR).toISOString(), task_id: "W1-T8000", step: "verdict.merged", pr_url: "https://github.com/o/r/pull/1" };
  const status = (record: Task): StatusProjection => deriveStatus(record, {
    ledgerPath, github: NO_GITHUB, readLedger: () => [...first, ...second, blockedRow, merge],
    readCreditStore: () => ({}), writeCreditStore: () => {}, now: () => later,
  });
  const record = loadPlan(planPath).byId.get(TASK_ID)!;
  assert.equal(status(record).independentFailureHold, "identical-refusal");
  const amended = { ...record, acceptance: [{ ...record.acceptance![0]!, proof: "grep: build in README.md" }] };
  assert.equal(status(amended).independentBlockRelease?.evidence, "proof_corrected", "the finished build is checked again (W1-T18774)");
});
