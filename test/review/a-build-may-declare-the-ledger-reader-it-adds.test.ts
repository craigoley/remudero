/**
 * A build that adds a ledger reader must declare it in src/lib/ledger-cold-readers.ts, a file its task rarely lists. The
 * commit, the push and the review admit whole new rows there and nothing else, and the pre-open repair tells the worker so.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import { canonicalScopeRefusal } from "#scripts/acceptance-author-gate.mjs";
import type { SelfServeGit } from "#src/lib/baseline-self-serve.js";
import { assertLedgerColdReaderCensusClean, LEDGER_COLD_READERS_FILE } from "#src/lib/ledger-cold-readers.js";
import { renderPreopenGatePrompt } from "#src/lib/preopen-gate.js";
import { renderFixPrompt, scopeGuardOutOfScopeFiles } from "#src/lib/prompt-render.js";
import { admittedOutsideScope } from "#src/lib/review-scope-admission.js";
import { isAdditiveRegistrationChange, REVIEW_ADMITTED_ROW_PATHS } from "#src/lib/sweep.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { commitWorkerEdits } from "#test/helpers/run-task-test.js";

const REAL = readFileSync(join(REPO_ROOT, LEDGER_COLD_READERS_FILE), "utf8");
const OPEN = "export const LEDGER_COLD_READER_REGISTRY: readonly LedgerColdReaderRow[] = [\n";
const LIST_NAME = '"src/lib/task-dispatch-hold.ts": "emitterRecordsPlanOnlyFiling"';
const ROW = '  { file: "src/lib/new-reader.ts", site: "readsNew", cold: "full-history",\n    reason: "reads every archive with no cold check" },\n';
const declared = ["src/lib/new-reader.ts"];

function edited(from: string, to: string, source = REAL): string {
  assert.equal(source.split(from).length, 2, `the real registry holds this text once: ${from}`);
  return source.replace(from, () => to);
}
const withRow = (row = ROW): string => edited(OPEN, OPEN + row);
// Chosen by content: a build may add its row above every other one, and then the first row can hold another value.
const KEPT: string = REAL.slice(REAL.indexOf(OPEN) + OPEN.length).split(/(?<=\},\n)/)
  .find((row) => row.startsWith("  { file: ") && row.includes('cold: "refuses"')) ?? "";
assert.ok(KEPT, 'the real registry holds a whole row with cold: "refuses"');

const REFUSED: Array<[string, string]> = [
  ["nothing changed", REAL],
  ["an existing row changed", edited(KEPT, KEPT.replace('cold: "refuses"', 'cold: "never-reaches"'))],
  ["an existing row changed beside a new one", edited(KEPT, ROW + KEPT.replace('cold: "refuses"', 'cold: "never-reaches"'))],
  ["an existing row removed", edited(KEPT, "")],
  ["an existing row removed beside a new one", edited(KEPT, ROW)],
  ["a name added to a declare list", edited(LIST_NAME, LIST_NAME.replace('Filing"', 'Filing readsNew"'))],
  ["a line added to a declare list", edited(LIST_NAME, `${LIST_NAME},\n    "src/lib/new-reader.ts": "readsNew"`)],
  ["a new declare list", withRow('  ...declare("never-reaches", LIVE_ONLY, { "src/lib/new-reader.ts": "readsNew" }),\n')],
  ["a row a kept row already declares", withRow(KEPT)],
  ["the same row twice", withRow(ROW + ROW)],
  ["a reason that is not plain text", withRow(ROW.replace('"reads every archive with no cold check"', "UNION_READ"))],
  ["a blank reason", withRow(ROW.replace("reads every archive with no cold check", " "))],
  ["a field missing", withRow(ROW.replace('site: "readsNew", ', ""))],
  ["a field more", withRow(ROW.replace('site: "readsNew"', 'site: "readsNew", note: "x"'))],
  ["a field twice", withRow(ROW.replace('site: "readsNew"', 'file: "src/lib/other.ts"'))],
  ["a computed row", withRow(ROW.replace('cold: "full-history"', 'cold: pick("full-history")'))],
  ["code after the row", withRow(ROW.replace(" },\n", " } as LedgerColdReaderRow,\n"))],
  ["a bare string", withRow('  "src/lib/new-reader.ts readsNew",\n')],
  ["code outside the registry", withRow().replace("/** The reader's own module", "export const outside = 1;\n/** The reader's own module")],
  ["the census itself weakened", withRow().replace("if (findings.length === 0) return;", "return;")],
];

/** Review's own scope check of a pull request that changes the reader and the registry; `after` undefined deletes the registry. */
async function judged(after: string | undefined, files = declared, beside: string[] = []) {
  const diffPaths = [...declared, LEDGER_COLD_READERS_FILE, ...beside];
  const git: SelfServeGit = async (args) => {
    const text = args[1] === `base:${LEDGER_COLD_READERS_FILE}` ? REAL : args[1] === `head:${LEDGER_COLD_READERS_FILE}` ? after : undefined;
    if (args[0] !== "show" || text === undefined) throw new Error(`fatal: ${args.join(" ")} is not there`);
    return text;
  };
  const { paths, notes } = await admittedOutsideScope({ files, diffPaths, mergeBase: "base", headSha: "head", git });
  const refusal = canonicalScopeRefusal("W1-T1", { outcome: "found", files }, diffPaths.filter((path) => !paths.has(path)), false);
  return { notes, refused: refusal?.message.match(/"[^"]+"/g) ?? [] };
}

test("W1-T19931: a build commits and pushes the new reader row its task does not list", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-cold-row-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runGit = (args: string[]): string =>
    args[0] === "status" ? ` M ${LEDGER_COLD_READERS_FILE}\0` : args[0] === "show" ? REAL : args[0] === "rev-parse" ? "new-head\n" : "";
  const commit = (after: string) => {
    mkdirSync(dirname(join(dir, LEDGER_COLD_READERS_FILE)), { recursive: true });
    writeFileSync(join(dir, LEDGER_COLD_READERS_FILE), after);
    return commitWorkerEdits(dir, declared, "fix(ledger): declare the new reader", { runGit });
  };
  const result = commit(withRow());
  assert.deepEqual([result.committed, result.admittedRegistrations, result.undeclared], [true, [LEDGER_COLD_READERS_FILE], []]);
  const change = { path: LEDGER_COLD_READERS_FILE, before: REAL, after: withRow() };
  assert.deepEqual(scopeGuardOutOfScopeFiles([LEDGER_COLD_READERS_FILE], declared, [change]), []);
  const second = ROW.replace("readsNew", "readsMore");
  assert.equal(isAdditiveRegistrationChange({ ...change, after: withRow(ROW + second) }), true, "two new readers");
  assert.equal(isAdditiveRegistrationChange({ ...change, after: withRow(ROW.replace('"readsNew"', '""')) }), true, "a read under no name");
});

test("W1-T19931: review admits a new reader row outside the task's files", async () => {
  assert.deepEqual(await judged(withRow()), { notes: [`new registry rows admitted: ${LEDGER_COLD_READERS_FILE}`], refused: [] });
  assert.deepEqual((await judged(withRow(), declared, ["docs/x.md"])).refused, ['"docs/x.md"'], "the row opens no other path");
});

test("W1-T19931: any other edit of the reader registry is still refused at the commit and at review", async () => {
  for (const [name, after] of REFUSED) {
    assert.equal(isAdditiveRegistrationChange({ path: LEDGER_COLD_READERS_FILE, before: REAL, after }), false, name);
    assert.deepEqual(await judged(after), {
      notes: [`edit of ${LEDGER_COLD_READERS_FILE} not admitted: it does more than add whole new rows`], refused: [`"${LEDGER_COLD_READERS_FILE}"`],
    }, name);
  }
  assert.deepEqual((await judged(undefined)).refused, [`"${LEDGER_COLD_READERS_FILE}"`], "a deleted registry");
});

test("W1-T19931: only the reader registry gains this review rule, and a task that lists it is judged by its files", async () => {
  assert.deepEqual(REVIEW_ADMITTED_ROW_PATHS, [LEDGER_COLD_READERS_FILE]);
  assert.deepEqual(await judged(REFUSED[1]![1], [...declared, LEDGER_COLD_READERS_FILE]), { notes: [], refused: [] });
});

test("W1-T19931: the repair prompts tell the worker it may add the row", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-cold-census-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "new-reader.ts"), "export function readsNew(dir: string) {\n  return readLedgerUnionRecords(dir);\n}\n");
  let failure = "";
  try { assertLedgerColdReaderCensusClean(root, []); } catch (error) { failure = (error as Error).message; }
  assert.match(failure, /undeclared reader: src\/new-reader\.ts readsNew/, "the census's own words are what the prompts look for");

  const step = "older-test: test/ledger/census.test.ts";
  const exception = /harness also commits NEW rows in src\/lib\/ledger-cold-readers\.ts/;
  assert.match(renderPreopenGatePrompt([step], true, { [step]: failure }), exception);
  assert.doesNotMatch(renderPreopenGatePrompt([step], true, { [step]: "another failure" }), exception);
  assert.doesNotMatch(renderPreopenGatePrompt([step], true), exception);

  const fix = (logTail: string) => renderFixPrompt({ task: { id: "W1-T19931", title: "fixture", files: declared }, round: 1,
    branch: "run-W1-T19931-1", evidence: { ciFailures: [{ name: "ci-shard (4/8)", logTail }] } });
  assert.match(fix(failure), /src\/lib\/ledger-cold-readers\.ts takes only whole new \{ file, site, cold, reason \} rows/);
  assert.doesNotMatch(fix("another failure"), /LEDGER_COLD_READER_REGISTRY/);
});
