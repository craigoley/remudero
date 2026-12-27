/**
 * A pull request whose own file main changed merges on a check of its merge with main. That check was asked for only once CI
 * was green, so its whole run was added to the wait. It now runs beside CI when no other check is in line, and the merge step
 * finds the pass. Every other answer, and every pass main has outrun, is asked for again at green as before.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { acquireDrainLock } from "#src/lib/drain-lock.js";
// The namespace form, so this suite still loads (and reddens on behaviour) against a source without the new entries.
import * as arm from "#src/lib/arm-auto-merge.js";
import type { loadConfig } from "#src/lib/config.js";
import * as check from "#src/lib/merged-head-check.js";
import { mergedHeadTypechecks } from "#src/lib/merge-probe.js";
import { runDaemonSweep } from "#test/helpers/daemon-sweeps.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;
const text = (first: string, last: string): string =>
  `export const limit = ${first};\n${Array.from({ length: 12 }, (_, i) => `// line ${i}`).join("\n")}\nexport const label = ${last};\n`;

function commit(repo: GitRepo, path: string, body: string): string {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), body);
  repo.git("add", "--", path);
  repo.git("commit", "-q", "-m", path);
  return repo.git("rev-parse", "HEAD");
}

/** Two pull requests that edit src/shared.ts, and the clone their merges with main are checked in. `types` answers each type
 *  check, and `checked` holds the head and the main of each one that started. */
function world(t: TestContext, over: { numbers?: [number, number]; types?: () => Promise<"passes" | "merged_fails"> } = {}) {
  const [one, two] = over.numbers ?? [7, 8];
  const root = ownedFixtureDir(t, "early-merge-check").dir;
  const origin = gitRepo({ scope: t, kind: "early-merge-origin" });
  commit(origin, "package.json", "{}\n");
  commit(origin, "package-lock.json", "{}\n");
  const base = commit(origin, "src/shared.ts", text("1", "1"));
  mkdirSync(join(root, "repos"), { recursive: true });
  const clone = join(root, "repos", "widget");
  renameSync(gitRepo({ cloneFrom: origin.dir, kind: "early-merge-clone" }).dir, clone);
  mkdirSync(join(clone, "node_modules"));
  const [first, second] = [one, two].map((prNumber): check.MergedHeadTarget => {
    origin.git("checkout", "-q", "-b", `pr-${prNumber}`, base);
    const headSha = commit(origin, "src/shared.ts", text(String(prNumber), "1"));
    origin.git("update-ref", `refs/pull/${prNumber}/head`, headSha);
    return { prNumber, baseRef: "main", headSha };
  }) as [check.MergedHeadTarget, check.MergedHeadTarget];
  origin.git("checkout", "-q", "main");
  const checked: Array<[string, string]> = [];
  check.registerMergedTreeTypecheck(async (wt, { mainRef }) => {
    checked.push([origin.git("-C", wt, "rev-parse", "HEAD"), mainRef]);
    const outcome = await (over.types?.() ?? "passes");
    return outcome === "passes" ? { outcome } : { outcome, text: "src/shared.ts(1,1): error" };
  });
  t.after(() => check.registerMergedTreeTypecheck(mergedHeadTypechecks));
  const merges: string[] = [];
  t.after(check.watchMergedHeadPasses((headSha) => { merges.push(headSha); }));
  const lock = join(root, "state", "merged-head-check.lock");
  let label = 1;
  return {
    root, lock, first, second, checked, merges, main: () => origin.git("rev-parse", "main"),
    /** Main changes the pull requests' own file, away from their line. */
    ownFileMoves: () => commit(origin, "src/shared.ts", text("1", String(++label))),
    otherFileMoves: () => commit(origin, "src/other.ts", `export const other = ${++label};\n`),
    early: (target: check.MergedHeadTarget) => check.checkMergedHeadEarly(clone, target, lock, origin.git("rev-parse", "main")),
    ask: (target: check.MergedHeadTarget, wait: boolean) => check.judgeMergedHead(clone, target, lock, wait),
  };
}

/** A type check that stays open until told to answer. */
function gate() {
  let answer!: (outcome: "passes" | "merged_fails") => void;
  const held = new Promise<"passes" | "merged_fails">((resolve) => { answer = resolve; });
  return { held, answer };
}
const until = async (met: () => boolean): Promise<void> => {
  for (let i = 0; i < 800 && !met(); i++) await new Promise((done) => setTimeout(done, 25));
  assert.ok(met(), "it never came");
};

test("a pass made while CI ran answers the merge step at once, also after main moves over other files", async (t) => {
  const w = world(t);
  const checkedMain = w.ownFileMoves();
  await w.early(w.first);
  assert.deepEqual(w.merges, [], "CI still runs, so no merge is woken");
  w.otherFileMoves();
  const judged = await w.ask(w.first, false);
  assert.deepEqual([judged.verdict, judged.mainSha], ["pass", checkedMain], judged.reason);
  assert.equal(check.mergedHeadLedgerFields(judged).early, true, "the ledger can tell such a check apart");
  assert.deepEqual(w.checked, [[w.first.headSha, checkedMain]], "one check in all");
  assert.equal(existsSync(w.lock), false);
});

test("an early pass that main outran is asked for anew, and spends none of the head's one allowed outrun", async (t) => {
  const w = world(t);
  w.ownFileMoves();
  await w.early(w.first);
  w.ownFileMoves();
  assert.equal((await w.ask(w.first, false)).verdict, "running", "the merge step's own check starts");
  await until(() => w.merges.length === 1);
  const seen = w.ownFileMoves();
  const outrun = await w.ask(w.first, false);
  assert.deepEqual([outrun.verdict, outrun.early], ["running", undefined], "its first outrun asks again and updates no branch");
  const judged = await w.ask(w.first, true);
  assert.deepEqual([judged.verdict, judged.mainSha, w.checked.length], ["pass", seen, 3], judged.reason);
});

test("an early answer that is no pass is dropped, and the head gets no second early check", async (t) => {
  let outcome: "passes" | "merged_fails" = "merged_fails";
  const w = world(t, { types: async () => outcome });
  w.ownFileMoves();
  await w.early(w.first);
  await w.early(w.first);
  assert.equal(w.checked.length, 1);
  outcome = "passes";
  const judged = await w.ask(w.first, true);
  assert.deepEqual([judged.verdict, judged.early, w.checked.length], ["pass", undefined, 2], "the merge step's own check decides");
});

test("a head that main has not met is looked at once for each main, and checked once main meets it", async (t) => {
  const w = world(t);
  await w.early(w.first);
  mkdirSync(join(w.root, "state"), { recursive: true });
  const held = acquireDrainLock(w.lock);
  await w.early(w.first);
  held.release();
  assert.deepEqual(w.checked, []);
  const met = w.ownFileMoves();
  await w.early(w.first);
  assert.deepEqual(w.checked, [[w.first.headSha, met]]);
});

test("an early check never stands in line behind another, in this process or the next", async (t) => {
  const { held, answer } = gate();
  const w = world(t, { types: () => held });
  w.ownFileMoves();
  mkdirSync(join(w.root, "state"), { recursive: true });
  const elsewhere = acquireDrainLock(w.lock);
  await w.early(w.second);
  elsewhere.release();
  assert.equal((await w.ask(w.first, false)).verdict, "running");
  await w.early(w.second);
  answer("passes");
  assert.equal((await w.ask(w.first, true)).verdict, "pass");
  assert.deepEqual(w.checked.map(([headSha]) => headSha), [w.first.headSha]);
  await w.early(w.second);
  assert.deepEqual(w.checked.map(([headSha]) => headSha), [w.first.headSha, w.second.headSha], "a free line takes it");
});

test("a head whose CI ends during its early check merges on that pass at once", async (t) => {
  const { held, answer } = gate();
  const w = world(t, { types: () => held });
  w.ownFileMoves();
  const early = w.early(w.first);
  await until(() => w.checked.length === 1);
  assert.equal((await w.ask(w.first, false)).verdict, "running");
  answer("passes");
  await early;
  assert.deepEqual(w.merges, [w.first.headSha], "its merge is woken");
  assert.equal((await w.ask(w.first, false)).verdict, "pass");
  assert.equal(w.checked.length, 1);
});

test("a head whose CI ends during an early check that fails is checked again without being asked for", async (t) => {
  const outcomes: Array<"passes" | "merged_fails"> = ["merged_fails"];
  const { held, answer } = gate();
  const w = world(t, { types: async () => outcomes.shift() === undefined ? "passes" : held });
  w.ownFileMoves();
  const early = w.early(w.first);
  await until(() => w.checked.length === 1);
  const waiting = w.ask(w.first, true);
  assert.equal((await w.ask(w.first, false)).verdict, "running");
  answer("merged_fails");
  await early;
  const judged = await waiting;
  assert.deepEqual([judged.verdict, judged.early, w.checked.length], ["pass", undefined, 2], judged.reason);
  assert.deepEqual(w.merges, [w.first.headSha]);
});

const AT = "2026-12-27T12:00:00.000Z";
const HEAD = "a".repeat(40);
const running = (n: number, over: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber: n, prUrl: `https://github.com/acme/widget/pull/${n}`, taskId: `W1-T${n}`, reviewState: "success", checksState: "pending",
  unmetCriteria: [], priorStrikes: 0, lastActivityAt: AT, headSha: HEAD, autoMergeArmed: false, ...over,
});
const passedReview = (n: number, over: Row = {}): Row => ({ ts: AT, run_id: `REVIEW-${n}`, task_id: `W1-T${n}`, step: "review.posted",
  pr_url: `https://github.com/acme/widget/pull/${n}`, head_sha: HEAD, state: "success", capped: false, plan_only: false, ...over });

test("the sweep asks for it only for a head that nothing but its running checks holds", async (t) => {
  const asked = async (pr: OpenPrView, rows: Row[], over: Partial<SweepDeps> = {}): Promise<unknown[]> => {
    const calls: unknown[] = [];
    await runSweep([pr], {
      arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {}, readMainTip: () => "main-tip", runId: "SWEEP",
      ledgerPath: join(ownedFixtureDir(t, "early-merge-check").dir, "ledger.ndjson"), now: () => Date.parse(AT) + 60_000,
      readLedger: () => rows, log: () => {}, checkMergeBesideCi: async (view, mainSha) => { calls.push([view.prNumber, mainSha]); }, ...over,
    });
    return calls;
  };
  assert.deepEqual(await asked(running(1), [passedReview(1)]), [[1, "main-tip"]]);
  const quiet: Array<[string, OpenPrView, Row[], Partial<SweepDeps>?]> = [
    ["its review still runs", running(1, { reviewState: "pending" }), [passedReview(1)]],
    ["its checks are green, so the merge step asks", running(1, { checksState: "green" }), [passedReview(1)]],
    ["a capped pass", running(1), [passedReview(1, { capped: true })]],
    ["a plan pull request", running(1, { isPlanFiling: true }), [passedReview(1)]],
    ["a pull request only its owner merges", running(1, { headRefName: "field-trials/daily-field-note" }), [passedReview(1)]],
    ["a head the risk judge stopped", running(1), [passedReview(1),
      { ts: AT, step: "risk_judge.escalated", task_id: "W1-T1", pr_url: running(1).prUrl, pr_number: 1, head_sha: HEAD }]],
    ["a pass that only reports", running(1), [passedReview(1)], { dryRun: true }],
  ];
  for (const [why, pr, rows, over] of quiet) assert.deepEqual(await asked(pr, rows, over), [], why);
});

test("an early check that throws is named and stops nothing", async (t) => {
  const said = t.mock.method(console, "error", () => {});
  const summary = await runSweep([running(4)], {
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {}, runId: "SWEEP", now: () => Date.parse(AT) + 60_000,
    ledgerPath: join(ownedFixtureDir(t, "early-merge-check").dir, "ledger.ndjson"), readLedger: () => [passedReview(4)], log: () => {},
    checkMergeBesideCi: async () => { throw new Error("no base ref"); },
  });
  await new Promise((done) => setImmediate(done));
  assert.equal(summary.actions.length, 1);
  assert.ok(said.mock.calls.some((call) => /merge check beside CI: PR #4: no base ref/.test(String(call.arguments[0]))));
});

test("both of the daemon's sweeps check a passed head's merge while its CI runs", async (t) => {
  for (const [name, n] of [["full", 7041], ["light", 7042]] as const) {
    const w = world(t, { numbers: [n, n + 10] });
    const mainTip = w.ownFileMoves();
    const row = { number: n, state: "open", base: { ref: "main" } };
    await withGhShim([{ when: `/pulls/${n}`, stdout: JSON.stringify(row) }], async () => {
      await runDaemonSweep(name, { root: w.root, mainTip, rows: [passedReview(n, { head_sha: w.first.headSha })],
        judge: async () => ({ action: "proceed", reason: "narrow" }),
        prs: [running(n, { headSha: w.first.headSha, lastActivityAt: new Date().toISOString(), headRefName: `run-W1-T${n}-1798039664548`,
          mergeState: "clean", planFilingSource: "not-plan-only" })] });
      await until(() => w.checked.length === 1 && !existsSync(w.lock));
    });
    assert.deepEqual(w.checked, [[w.first.headSha, mainTip]], `the ${name} sweep`);
    assert.equal((await w.ask(w.first, false)).verdict, "pass");
    const reads = await withGhShim([], async (gh) => {
      await arm.mergedHeadDeps((() => ({ root: w.root })) as unknown as typeof loadConfig).checkBesideCi(running(n).prUrl, w.first.headSha, w.ownFileMoves());
      return gh.calls().length;
    });
    assert.equal(reads, 0, "a head already checked early costs no GitHub read");
  }
});
