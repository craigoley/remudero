// W1-T17027: a base re-run cut short by a timeout at its derived bound runs once more with the time the step has left,
// so a failure main also has is labelled also red; the failure row counts what stays unattributed by cause.
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import * as authorModule from "#scripts/preflight-author.mjs";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Entry = { file: string | null; title: string; state: string; reason: string; cause?: string };
type Result = { tests: Entry[]; byCause: Record<string, number>; base: { boundMs: number; retryBoundMs?: number | null } };
type Raw = { status: number | null; signal?: string | null; stdout?: string; stderr?: string; error?: Error };
type Run = { file: string; args: string[]; cwd: string; boundMs: number; attempt: number };
const author = authorModule as unknown as {
  attributeFailures(input: Record<string, unknown>): Result;
  authorVerdictRow(receipt: Record<string, unknown>, options: Record<string, unknown>): Record<string, unknown>;
};

const HEAD = "a".repeat(40), BASE = "b".repeat(40), MERGE_BASE = "c".repeat(40);
const FILE = "test/a.test.ts", TITLE = "red at both";
const CEILING = 60_000;
const ok = (stdout = ""): Raw => ({ status: 0, signal: null, stdout, stderr: "" });
const tap = (cwd: string, ...titles: string[]): string => [
  "TAP version 13",
  ...titles.flatMap((title, index) => [`# Subtest: ${title}`, `not ok ${index + 1} - ${title}`, "  ---", "  duration_ms: 1", "  type: 'test'",
    `  location: '${join(cwd, FILE)}:1:1'`, "  failureType: 'testCodeFailure'", "  ..."]),
  `# tests ${titles.length + 1}`, "# suites 0", "# pass 1", `# fail ${titles.length}`, "# cancelled 0", "# skipped 0", "# todo 0", ""].join("\n");
const timedOut = (): Raw => ({ status: null, signal: "SIGTERM", stdout: "", stderr: "",
  error: Object.assign(new Error("native step exceeded"), { code: "ERR_AUTHOR_STEP_TIMEOUT" }) });

function git(overrides: { mergeBase?: Raw; diff?: Raw } = {}) {
  return (args: string[]): Raw => {
    if (args[0] === "merge-base") return overrides.mergeBase ?? ok(`${MERGE_BASE}\n`);
    if (args[0] === "diff") return overrides.diff ?? ok();
    if (args[0] === "worktree" && args[1] === "add") { mkdirSync(String(args[3]), { recursive: true }); return ok(); }
    if (args[0] === "worktree" && args[1] === "remove") { rmSync(String(args[3]), { recursive: true, force: true }); return ok(); }
    return ok();
  };
}

/** Virtual time: a base run that needs `neededMs` is killed at its bound by a timeout, and finishes with a full report inside it. */
function harness(neededMs: number, titles: string[], overrides: { mergeBase?: Raw; diff?: Raw } = {}) {
  const clock = { t: 0 };
  const runs: Run[] = [];
  const run = (input: Run): Raw => {
    runs.push(input);
    if (neededMs > input.boundMs) { clock.t += input.boundMs; return timedOut(); }
    clock.t += neededMs;
    return ok(tap(input.cwd, ...titles));
  };
  const attribute = (extra: Record<string, unknown> = {}): Result => author.attributeFailures({
    root: REPO_ROOT, baseSha: BASE, headSha: HEAD, failing: [{ file: FILE, title: TITLE }], headMs: 5000, measured: 900, ceilingMs: CEILING,
    nodeModules: makeTempDir("author-base-retry-deps"), runnerArgs: (files: string[]) => ["--test", ...files], git: git(overrides),
    runBase: run, now: () => clock.t, ...extra });
  return { runs, attribute };
}

test("W1-T17027 criterion 1: a base run cut short at a derived bound below the ceiling runs once more with the ceiling less the time the first run used, and a completed second run naming the title labels it also red", () => {
  const h = harness(20_000, [TITLE]);
  const result = h.attribute();
  assert.equal(h.runs.length, 2, "the cut-short run is run once more, in the same files");
  assert.deepEqual(h.runs.map((run) => run.boundMs), [5900, CEILING - 5900]);
  assert.equal(h.runs[0]!.cwd, h.runs[1]!.cwd, "the second run is in the same scratch worktree");
  assert.deepEqual(h.runs[0]!.args.slice(0, 1), h.runs[1]!.args.slice(0, 1));
  assert.deepEqual(h.runs.map((run) => run.attempt), [1, 2]);
  assert.equal(result.tests[0]!.state, "also-red", result.tests[0]!.reason);
  assert.deepEqual([result.base.boundMs, result.base.retryBoundMs], [5900, CEILING - 5900], "the receipt records both bounds");
  // A second run that completes without the title says the change caused it.
  assert.equal(harness(20_000, []).attribute().tests[0]!.state, "only-head");
  // Positive control: the same failure with no second run leaves the title unattributed (origin/main's behaviour).
  const alone = harness(20_000, [TITLE]);
  const once = alone.attribute({ runBase: (run: Run): Raw => { alone.runs.push(run); return timedOut(); } });
  assert.equal(once.tests[0]!.state, "unattributed");
});

test("W1-T17027 criterion 2: the failure row counts its unattributed tests by cause, so a cut-short base run reads apart from the rest", () => {
  const cut = harness(CEILING * 2, [TITLE]).attribute();
  assert.deepEqual(cut.byCause, { "cut-short": 1, "no-summary": 0, "lockfile-differs": 0, "no-merge-base": 0, other: 0 });
  assert.equal(cut.tests[0]!.cause, "cut-short");
  const noSummary = harness(1, []).attribute({ runBase: () => ok("no summary here") });
  assert.deepEqual(noSummary.byCause, { "cut-short": 0, "no-summary": 1, "lockfile-differs": 0, "no-merge-base": 0, other: 0 });
  const lock = harness(1, [TITLE], { diff: { status: 1, stdout: "", stderr: "" } }).attribute();
  assert.deepEqual(lock.byCause, { "cut-short": 0, "no-summary": 0, "lockfile-differs": 1, "no-merge-base": 0, other: 0 });
  const noBase = harness(1, [TITLE], { mergeBase: { status: 1, stdout: "", stderr: "" } }).attribute();
  assert.deepEqual(noBase.byCause, { "cut-short": 0, "no-summary": 0, "lockfile-differs": 0, "no-merge-base": 1, other: 0 });
  const other = harness(1, [TITLE]).attribute({ unnamed: 2 });
  assert.deepEqual(other.byCause, { "cut-short": 0, "no-summary": 0, "lockfile-differs": 0, "no-merge-base": 0, other: 2 }, "an unnamed failure is other");
  // The row carries the counts by cause beside the total; origin/main's row holds only the total.
  const receipt = { verdict: "failed", steps: [{ name: "affected-tests", ok: false }], startedAt: "2026-12-19T00:00:00.000Z",
    failureAttribution: { counts: { failingAtHead: 3, alsoFailingAtBase: 1, failingOnlyAtHead: 0, unattributed: 2 }, tests: [],
      unattributedByCause: { "cut-short": 2, "no-summary": 0, "lockfile-differs": 0, "no-merge-base": 0, other: 0 } } };
  const row = author.authorVerdictRow(receipt, { exitCode: 1, headRef: "run-W1-T17027-1" });
  assert.equal(row.failing_unattributed, 2);
  assert.deepEqual(row.failing_unattributed_by_cause, { cut_short: 2, no_summary: 0, lockfile_differs: 0, no_merge_base: 0, other: 0 });
});

test("W1-T17027 criterion 3: invariant only-a-completed-base-run-labels-also-red — a second run also cut short leaves every test unattributed, a title the completed run passes is only-head, there is never a third run, and a completed first run gets no second", () => {
  const twice = harness(CEILING * 2, [TITLE]);
  const left = twice.attribute({ failing: [{ file: FILE, title: TITLE }, { file: FILE, title: "second" }] });
  assert.equal(twice.runs.length, 2, "never a third run");
  assert.deepEqual(left.tests.map((entry) => entry.state), ["unattributed", "unattributed"]);
  assert.match(left.tests[0]!.reason, /cut short \(SIGTERM\) at its bound of 54100ms/, "the reason names the last bound");
  const mixed = harness(20_000, [TITLE]).attribute({ failing: [{ file: FILE, title: TITLE }, { file: FILE, title: "passes at base" }] });
  assert.deepEqual(mixed.tests.map((entry) => entry.state), ["also-red", "only-head"]);
  const first = harness(100, [TITLE]);
  assert.equal(first.attribute().tests[0]!.state, "also-red");
  assert.equal(first.runs.length, 1, "a first run that completes gets no second");
  // Only a timeout earns the second run: another incomplete result is unattributed at once.
  for (const raw of [{ status: null, signal: "SIGTERM" }, { status: null, signal: null, error: Object.assign(new Error("x"), { code: "ERR_AUTHOR_CAPTURE_INTERRUPTED" }) }] as Raw[]) {
    const other = harness(0, [TITLE]);
    const result = other.attribute({ runBase: (run: Run): Raw => { other.runs.push(run); return raw; } });
    assert.equal(other.runs.length, 1);
    assert.equal(result.tests[0]!.state, "unattributed");
  }
  // A first bound already at the ceiling has no time left to give.
  const capped = harness(CEILING * 2, [TITLE]);
  capped.attribute({ headMs: CEILING });
  assert.equal(capped.runs.length, 1);
  // A first run that used the whole ceiling leaves nothing for a second.
  const spent = harness(0, [TITLE]);
  let t = 0;
  const outcome = spent.attribute({ now: () => t, runBase: (run: Run): Raw => { spent.runs.push(run); t += CEILING; return timedOut(); } });
  assert.equal(spent.runs.length, 1);
  assert.equal(outcome.tests[0]!.state, "unattributed");
});
