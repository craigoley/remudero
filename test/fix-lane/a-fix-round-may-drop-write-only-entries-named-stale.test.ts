import assert from "node:assert/strict";
import { chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { WRITE_ONLY_LEDGER_BASELINE as baseline } from "#src/lib/baseline-self-serve.js";
import type { Config } from "#src/lib/config.js";
import { judgeStaleWriteOnlyRemoval } from "#src/lib/instrument-grant.js";
import { instrumentScopeForRound, isUngrantableInstrumentPath } from "#src/lib/proof-amendment.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { prBranchRepo } from "#test/helpers/pr-branch-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const stale = ["dispatch.lane_target", "dispatch.lane_target_held"];
const debt = ["a.inherited", ...stale, "z.kept"];
const recordOnly = { "audit.receipt": "an audit receipt nothing reads" };
const ledger = (writeOnly: string[], rows: Record<string, string> = recordOnly, note = "debt only shrinks") =>
  JSON.stringify({ _comment: note, writeOnly, recordOnly: rows }, null, 2) + "\n";
const before = ledger(debt);
const tightened = ledger(["a.inherited", "z.kept"]);
const taskId = "W1-T16028";
const branch = `run-${taskId}-1`;
const source = "src/reader.ts";

function fixture(t: TestContext) {
  const f = prBranchRepo(t, { kind: "stale-ledger-removal", branch,
    main: {
      [baseline]: before,
      "src/writer.ts": [...stale, "z.kept", "audit.receipt"].map(step => `log(${JSON.stringify(step)}, {});`).join("\n"),
      [source]: "export const reads = false;\n",
      "scripts/another-baseline.json": "{}\n",
    },
    pr: { [source]: `export const reads = row => ${JSON.stringify(stale)}.includes(row.step);\n` },
  });
  f.repo.git("config", "user.name", "fixture");
  f.repo.git("config", "user.email", "fixture@example.invalid");
  return { ...f, round: { worktreePath: f.repo.dir, roundStartSha: f.head } };
}

async function fixRound(t: TestContext, after: string, options: {
  extraInstrument?: boolean; uncommittedReader?: boolean; harnessCommitsFix?: boolean; workerCommitsSource?: boolean;
  omitCommitMessage?: boolean; harnessCommitThrows?: boolean;
} = {}) {
  const f = fixture(t);
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const pushes: string[] = [];
  const issues: string[] = [];
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const review = { state: "failure" as const, headSha: f.head, criteria: [], testTheater: false,
    summary: "required checks red", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    reviewerOutcome: "sweep-reconstructed-ci-log" };
  const outcome = await runFixRung({
    taskId, runId: "stale-removal", task: { id: taskId, title: "repair a ledger reader", files: [source] },
    prUrl: "https://github.com/acme/remudero/pull/21613", branch, worktreePath: f.repo.dir,
    guardRoundHead: true,
    mount, settingsFile: join(f.repo.dir, "settings.json"), initialSessionId: "initial", initialReview: review,
    config: { root: f.repo.dir, workerProviders: { harnessCommitsFix: options.harnessCommitsFix ?? true } } as Config,
    budgetUsd: 5, strikeCap: 1,
    ciFailures: [{ name: "ci-shard (1/8)", logTail: "ledger reader assertion failed" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: f.repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "the operator owns instruments" }),
    deps: {
      ...(options.harnessCommitThrows ? { harnessCommitForShellLessWorker: () => { throw new Error("the commit seam failed"); } } : {}),
      spawn: async () => {
        f.write(baseline, after);
        if (options.extraInstrument) f.write("scripts/another-baseline.json", "{\"changed\": true}\n");
        if (options.uncommittedReader) f.write("src/private-reader.ts", 'export const reads = row => row.step === "z.kept";\n');
        if (options.workerCommitsSource) {
          f.write(source, `export const reads = row => ${JSON.stringify(stale)}.includes(row.step);\nexport const repaired = true;\n`);
          f.repo.git("add", source);
          f.repo.git("commit", "-qm", "worker source repair");
        }
        return { provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1,
          text: `FIX_OUTCOME: NEEDS_SCOPE ${baseline}\n` + (options.omitCommitMessage ? "" : "COMMIT_MESSAGE: fix(ledger): remove stale debt"), blocks: [],
          stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false } satisfies WorkerResult;
      },
      fetchPrBody: async () => `Repair the ledger reader.\n\nRemudero-Task: ${taskId}`,
      fetchPrDiffFiles: async () => [source],
      push: (_worktree, _branch, sha) => { pushes.push(sha ?? assert.fail("push must name its head")); },
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: pushes.at(-1) ?? f.head }),
      readHeadShaForProvenance: () => pushes.at(-1) ?? f.head,
      readRemoteBranchHead: async () => pushes.at(-1) ?? f.head,
      issues: { create: (_title, body) => { issues.push(body); return "https://github.com/acme/remudero/issues/1"; },
        listOpen: () => [], comment: () => {} },
      ledgerPath: join(f.repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, ...fields }); }, say: () => {}, account: result => result,
    },
  });
  return { ...f, rows, pushes, issues, outcome };
}

test("W1-T16028 criterion 1: a saved removal of exactly this head's STALE debt reaches the fix push", async t => {
  const f = fixture(t);
  f.write(baseline, tightened);
  assert.deepEqual(await judgeStaleWriteOnlyRemoval(f.round), { admitted: true, removed: stale });
  assert.deepEqual(await instrumentScopeForRound([baseline], f.round), { blocked: [], admitted: [baseline] });
  assert.equal(isUngrantableInstrumentPath(baseline), true, "the path alone still grants no authority");

  const round = await fixRound(t, tightened);
  assert.equal(round.outcome.outcome, "fixed", JSON.stringify(round.rows));
  assert.equal(round.pushes.length, 1);
  assert.deepEqual(round.issues, []);
  assert.deepEqual(round.rows.filter(row => row.step === "fix.stood_down"), []);
  assert.deepEqual(round.rows.find(row => row.step === "fix.baseline_self_served")?.removed_debt, stale);
  assert.equal(round.repo.git("show", `HEAD:${baseline}`) + "\n", tightened);
});

test("W1-T16028 criterion 2: growth, non-STALE removals and other instrument edits retain the stand-down", async t => {
  const control = fixture(t);
  control.write(baseline, tightened);
  assert.deepEqual(await instrumentScopeForRound([baseline], control.round), { blocked: [], admitted: [baseline] });
  const cases: Array<[string, string, boolean?]> = [
    ["new debt", ledger(["a.inherited", "new.debt", "z.kept"])],
    ["new recordOnly", ledger(["a.inherited", "z.kept"], { ...recordOnly, "new.receipt": "an audit row" })],
    ["live debt removed", ledger(["a.inherited"])],
    ["inherited drift removed", ledger(["z.kept"])],
    ["only part of STALE removed", ledger(["a.inherited", stale[1]!, "z.kept"])],
    ["recordOnly removed", ledger(["a.inherited", "z.kept"], {})],
    ["comment changed", ledger(["a.inherited", "z.kept"], recordOnly, "rewritten")],
    ["format changed", tightened.replace("  \"_comment\"", "    \"_comment\"")],
    ["another instrument changed", tightened, true],
    ["invalid JSON", "{\n"],
  ];
  for (const [label, after, extra] of cases) await t.test(label, async t => {
    const round = await fixRound(t, after, { extraInstrument: extra });
    assert.equal(round.outcome.outcome, "stood_down");
    assert.equal(round.rows.find(row => row.step === "fix.stood_down")?.site, "rung.instrument_scope");
    assert.deepEqual(round.pushes, []);
    assert.equal(round.issues.length, 1);
    assert.match(round.issues[0]!, /instrument-path/);
  });
  assert.deepEqual(await instrumentScopeForRound(["scripts/another-baseline.json"], control.round),
    { blocked: ["scripts/another-baseline.json"], admitted: [] });
  for (const path of ["scripts/new-baseline.json", "stryker.conf.json"]) {
    control.write(path, "{}\n");
    assert.deepEqual(await instrumentScopeForRound([baseline], control.round), { blocked: [baseline], admitted: [] });
    rmSync(join(control.repo.dir, path));
  }
});

test("the ratchet measures saved source edits as well as the round's committed head", async t => {
  const f = fixture(t);
  f.write(baseline, tightened);
  f.write(source, "export const reads = false;\n");
  assert.equal((await judgeStaleWriteOnlyRemoval(f.round)).admitted, false, "the saved source no longer retires the debt");
  f.write("src/new-reader.ts", `export const reads = row => ${JSON.stringify([...stale, "z.kept"])}.includes(row.step);\n`);
  f.write(baseline, ledger(["a.inherited"]));
  assert.deepEqual(await judgeStaleWriteOnlyRemoval(f.round), { admitted: true, removed: [...stale, "z.kept"] });
});

test("an excluded source edit cannot justify removing debt from the committed candidate", async t => {
  const f = await fixRound(t, ledger(["a.inherited"]), { uncommittedReader: true });
  assert.equal(f.outcome.outcome, "stood_down");
  assert.equal(f.rows.find(row => row.step === "fix.stood_down")?.site, "rung.instrument_scope");
  assert.deepEqual(f.pushes, []);
  assert.equal(f.issues.length, 1);
});

test("a candidate the harness cannot commit escalates as before, with the judgment's reason", async t => {
  const f = await fixRound(t, tightened, { harnessCommitThrows: true });
  assert.equal(f.outcome.outcome, "stood_down");
  assert.equal(f.rows.find(row => row.step === "fix.stood_down")?.site, "rung.instrument_scope");
  assert.deepEqual(f.pushes, []);
  assert.equal(f.issues.length, 1);
  assert.match(String(f.rows.find(row => row.step === "fix.scope_amendment" && row.outcome === "stale-removal-refused")?.reason),
    /could not be committed: Error: the commit seam failed/);
  assert.equal(f.repo.git("rev-parse", "HEAD"), f.head, "a refused candidate is never installed");
});

test("a worker that owns git may leave the admitted baseline for the harness to commit", async t => {
  for (const workerCommitsSource of [false, true]) {
    const f = await fixRound(t, tightened, { harnessCommitsFix: false, workerCommitsSource, omitCommitMessage: true });
    assert.equal(f.outcome.outcome, "fixed", JSON.stringify(f.rows));
    assert.equal(f.pushes.length, 1);
    assert.deepEqual(f.issues, []);
    assert.equal(f.repo.git("show", `HEAD:${baseline}`) + "\n", tightened);
  }
});

test("a removal preserves the original layout and may empty the debt list", async t => {
  for (const empty of [false, true]) {
    const f = fixture(t);
    const doc = { metadata: { writeOnly: ["not.the.debt.list"] }, ...JSON.parse(before), writeOnly: empty ? stale : debt };
    f.write(baseline, JSON.stringify(doc) + "\n");
    f.repo.git("commit", "-qam", "baseline layout");
    const round = { ...f.round, roundStartSha: f.repo.git("rev-parse", "HEAD") };
    f.write(baseline, JSON.stringify({ ...doc, writeOnly: empty ? [] : ["a.inherited", "z.kept"] }) + "\n");
    assert.deepEqual(await judgeStaleWriteOnlyRemoval(round), { admitted: true, removed: stale });
  }
});

test("an unmeasurable or structural baseline change never grants scope", async t => {
  for (const fault of ["missing-base", "no-emissions", "unsorted", "mode", "deleted"] as const) await t.test(fault, async t => {
    const f = fixture(t);
    f.write(baseline, tightened);
    if (fault === "missing-base") f.repo.git("update-ref", "-d", "refs/remotes/origin/main");
    if (fault === "no-emissions") f.write("src/writer.ts", "export const quiet = true;\n");
    if (fault === "unsorted") f.write(baseline, ledger(["z.kept", "a.inherited"]));
    if (fault === "mode") chmodSync(join(f.repo.dir, baseline), 0o755);
    if (fault === "deleted") rmSync(join(f.repo.dir, baseline));
    const verdict = await judgeStaleWriteOnlyRemoval(f.round);
    assert.equal(verdict.admitted, false);
    assert.ok(!verdict.admitted && verdict.reason.length > 0, "an unread measurement carries its reason");
  });
  const f = fixture(t);
  f.write(baseline, ledger(debt, { ...recordOnly, "new.receipt": "an audit row" }));
  assert.equal((await judgeStaleWriteOnlyRemoval(f.round)).admitted, false, "a recordOnly addition removes no debt");
  const unreadable = await instrumentScopeForRound([baseline], { ...f.round, roundStartSha: "missing-ref" });
  assert.deepEqual(unreadable.blocked, [baseline]);
  assert.deepEqual(unreadable.admitted, []);
  assert.match(unreadable.reason!, /could not read the instrument diff/);
});
