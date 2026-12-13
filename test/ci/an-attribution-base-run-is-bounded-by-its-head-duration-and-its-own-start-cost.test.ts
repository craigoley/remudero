// W1-T13465: the author preflight's base re-run of a failing file is bounded by that file's head duration plus the start
// cost measured on the same run, so a loaded host does not cut it short and leave a real red unattributed.
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import * as authorModule from "#scripts/preflight-author.mjs";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Entry = { file: string | null; title: string; state: string; reason: string };
type Base = { boundMs: number; headMs: number | null; startMs: number | null };
type Result = { tests: Entry[]; base: Base };
type Raw = { status: number | null; signal?: string | null; stdout?: string; stderr?: string; error?: Error };
type Run = { file: string; args: string[]; cwd: string; boundMs: number };
const author = authorModule as unknown as {
  attributeFailures(input: Record<string, unknown>): Result;
  headStageStartMs(durations: { files: Record<string, number> }, stageMs: number, workers?: number): number | undefined;
};

const HEAD = "a".repeat(40), BASE = "b".repeat(40), MERGE_BASE = "c".repeat(40);
const ok = (stdout = ""): Raw => ({ status: 0, signal: null, stdout, stderr: "" });
const FILE = "test/a.test.ts", TITLE = "red at both";
const tap = (cwd: string, ...titles: string[]): string => [
  "TAP version 13",
  ...titles.flatMap((title, index) => [`# Subtest: ${title}`, `not ok ${index + 1} - ${title}`, "  ---", "  duration_ms: 1", "  type: 'test'",
    `  location: '${join(cwd, FILE)}:1:1'`, "  failureType: 'testCodeFailure'", "  ..."]),
  `# tests ${titles.length + 1}`, "# suites 0", "# pass 1", `# fail ${titles.length}`, "# cancelled 0", "# skipped 0", "# todo 0", ""].join("\n");

const git = (args: string[]): Raw => {
  if (args[0] === "merge-base") return ok(`${MERGE_BASE}\n`);
  if (args[0] === "cat-file" || args[0] === "diff") return ok();
  if (args[0] === "worktree" && args[1] === "add") { mkdirSync(String(args[3]), { recursive: true }); return ok(); }
  if (args[0] === "worktree" && args[1] === "remove") { rmSync(String(args[3]), { recursive: true, force: true }); return ok(); }
  return ok();
};
const attribute = (runBase: (run: Run) => Raw, extra: Record<string, unknown> = {}): Result =>
  author.attributeFailures({ root: REPO_ROOT, baseSha: BASE, headSha: HEAD, failing: [{ file: FILE, title: TITLE }], headMs: 5000,
    nodeModules: makeTempDir("author-base-bound-deps"), runnerArgs: (files: string[]) => ["--test", ...files], git, runBase, ...extra });

/** A base run that takes `neededMs` of (virtual) time: past its bound the runner is killed, inside it the report is complete. */
const taking = (neededMs: number, ...titles: string[]) => (run: Run): Raw =>
  neededMs > run.boundMs ? { status: null, signal: "SIGTERM", stdout: "", stderr: "" } : ok(tap(run.cwd, ...titles));

test("W1-T13465 criterion 1: the base run is bounded by the failing files' head duration plus the start cost measured on the same run, capped at the ceiling, and the receipt names both parts", () => {
  const bounds: number[] = [];
  const cases: Array<[headMs: number | undefined, startMs: number | undefined, ceilingMs: number, bound: number, parts: [number | null, number | null]]> = [
    [5000, 700, 60_000, 5700, [5000, 700]],
    [5000, 700.2, 60_000, 5701, [5000, 701]],
    [59_900, 700, 60_000, 60_000, [59_900, 700]],
    [5000, undefined, 60_000, 60_000, [5000, null]],
    [undefined, 700, 60_000, 60_000, [null, null]],
  ];
  for (const [headMs, startMs, ceilingMs, bound, parts] of cases) {
    const result = attribute((run) => { bounds.push(run.boundMs); return ok(tap(run.cwd, TITLE)); },
      { headMs, ceilingMs, startMs });
    assert.equal(bounds.at(-1), bound, `head ${headMs} start ${startMs} ceiling ${ceilingMs}`);
    assert.deepEqual([result.base.boundMs, result.base.headMs, result.base.startMs], [bound, ...parts], JSON.stringify(result.base));
  }
  // The start cost comes from this head stage's wall time less its reported file durations.
  assert.equal(author.headStageStartMs({ files: { slow: 1000, fast: 200 } }, 1800, 1), 600);
  assert.equal(author.headStageStartMs({ files: { a: 1000, b: 200 } }, 1800, 2), 1200);
  assert.equal(author.headStageStartMs({ files: { a: 1000 } }, 900), 0);
  assert.equal(author.headStageStartMs({ files: { a: 1000, bad: NaN } }, 1800), undefined);
  // Missing same-run measurement is unknown, never silently treated as zero.
  const unmeasured = attribute(() => ok(tap("/x", TITLE)), { ceilingMs: 60_000, startMs: undefined });
  assert.deepEqual([unmeasured.base.boundMs, unmeasured.base.startMs], [60_000, null]);
});

test("W1-T13465 criterion 2: a base run that needs its start cost plus the head duration completes and labels its failing test also red where the head duration alone cuts it short", () => {
  const needed = 5000 + 900;
  const derived = attribute(taking(needed, TITLE), { headMs: 5000, startMs: 900 });
  assert.equal(derived.tests[0]!.state, "also-red", derived.tests[0]!.reason);
  assert.equal(derived.base.boundMs, needed);
  // The same run under the head duration alone (origin/main's bound, no start part) is cut short and left unattributed.
  const headOnly = attribute(taking(needed, TITLE), { headMs: 5000, startMs: 0 });
  assert.equal(headOnly.base.boundMs, 5000);
  assert.equal(headOnly.tests[0]!.state, "unattributed");
  assert.match(headOnly.tests[0]!.reason, /cut short/);
});

test("W1-T13465 criterion 3: a-cut-short-base-run-never-labels-also-red — a run past the derived bound is unattributed with the bound and its parts named, and only a completed run naming the title labels it also red", () => {
  const cut = attribute(taking(10_000, TITLE), { headMs: 5000, startMs: 900 });
  assert.equal(cut.tests[0]!.state, "unattributed");
  assert.match(cut.tests[0]!.reason, /cut short \(SIGTERM\) at its bound of 5900ms \(head duration 5000ms \+ start cost 900ms, capped at \d+ms\)/);
  const capped = attribute(taking(10_000, TITLE), { headMs: 5000, ceilingMs: 5500, startMs: 900 });
  assert.equal(capped.base.boundMs, 5500);
  assert.match(capped.tests[0]!.reason, /bound of 5500ms \(head duration 5000ms \+ start cost 900ms, capped at 5500ms\)/);
  const unknownStart = attribute(taking(10_000, TITLE), { headMs: 5000, ceilingMs: 5500 });
  assert.match(unknownStart.tests[0]!.reason, /no measured start cost/);
  // A run cut short by its bound that still printed the title must not label it also red.
  const printed = attribute((run) => ({ status: null, signal: "SIGTERM", stdout: tap(run.cwd, TITLE), stderr: "" }), { startMs: 900 });
  assert.equal(printed.tests[0]!.state, "unattributed");
  // A completed run that does not name the title is not also red; one that names it is.
  assert.equal(attribute(taking(100), { startMs: 900 }).tests[0]!.state, "only-head");
  assert.equal(attribute(taking(100, TITLE), { startMs: 900 }).tests[0]!.state, "also-red");
});
