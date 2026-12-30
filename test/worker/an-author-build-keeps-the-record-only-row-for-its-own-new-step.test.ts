/**
 * W1-T17683: a build that adds a ledger step may commit the record-only row that step needs, though its task does not
 * declare the ledger. Every case commits through the real harness commit in a real git repository, starting from a
 * copy of this repository's own ledger file.
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { judgeWriteOnlyBaselineEdit, WRITE_ONLY_LEDGER_BASELINE as LEDGER } from "#src/lib/baseline-self-serve.js";
import { GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";
import { prBranchRepo } from "#test/helpers/pr-branch-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { harnessCommitForShellLessWorker } from "#test/helpers/run-task-commit-seam.js";

interface Doc { _comment: string; writeOnly: string[]; recordOnly: Record<string, string> }
const MAIN_TEXT = readFileSync(join(REPO_ROOT, LEDGER), "utf8");
const MAIN = JSON.parse(MAIN_TEXT) as Doc;
const MAIN_ROW = Object.keys(MAIN.recordOnly)[0]!;
const NEW_STEP = "zz.author_new_step";
const SOURCE = "src/lib/a.ts";
const EMITS_NEW = `log("zz.main_step", {});\nlog("${NEW_STEP}", { why: "x" });\n`;
const REASON = "An audit row an operator reads; nothing decides on it.";
const OUTSIDE = "every change the worker made is outside its declared files";

/** The ledger text after `change`, in the file's own format. */
const edited = (change: (doc: Doc) => void): string => {
  const doc = structuredClone(MAIN);
  change(doc);
  return `${JSON.stringify(doc, null, 2)}\n`;
};
const withRow = edited((doc) => { doc.recordOnly[NEW_STEP] = REASON; });

/** A build branch still at main, whose worker has left its edits uncommitted. */
function build(t: TestContext) {
  const { repo, base, write } = prBranchRepo(t, { kind: "author-record-only-row", branch: "run-W1-T1-1",
    main: { [LEDGER]: MAIN_TEXT, [SOURCE]: 'log("zz.main_step", {});\n', "src/lib/other.ts": "export {};\n", "docs/n.txt": "n\n" },
    pr: { "docs/n.txt": "discarded\n" } });
  repo.git("reset", "-q", "--hard", base);
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const commit = async (extra: { declaredPaths?: string[]; prTaskId?: string } = {}) => {
    const rows: Record<string, unknown>[] = [];
    await harnessCommitForShellLessWorker({
      harnessOwnsGit: true, commitCount: 0, report: "REPORT\nCOMMIT_MESSAGE: feat(lib): add a step", worktreePath: repo.dir,
      declaredPaths: [SOURCE], log: (step, fields) => rows.push({ step, ...fields }), say: () => {}, ...extra,
    });
    assert.equal(rows.length, 1, "one row per harness commit");
    return rows[0]!;
  };
  const committed = () => repo.git("diff", "--name-only", base, "HEAD").split("\n").filter(Boolean);
  return { repo, base, write, commit, committed };
}

/** Commit the new step beside this ledger text and require that the ledger alone is left out, for `reason`. */
async function leavesBaselineOut(t: TestContext, text: string, reason: RegExp, source = EMITS_NEW) {
  const b = build(t);
  b.write(SOURCE, source);
  b.write(LEDGER, text);
  const row = await b.commit();
  assert.equal(row.step, "implement.harness_commit");
  assert.deepEqual(row.undeclared, [LEDGER]);
  assert.match((row.ledger_edit_refused as string[]).join("\n"), reason);
  assert.equal(row.record_only_steps, undefined);
  assert.deepEqual(b.committed(), [SOURCE]);
  assert.equal(readFileSync(join(b.repo.dir, LEDGER), "utf8"), text, "the refused edit stays in the worktree");
}

test("W1-T19431 criterion 6: a record-only row for the build's own new step still commits beside its source", async (t) => {
  const b = build(t);
  b.write(SOURCE, EMITS_NEW);
  b.write(LEDGER, withRow);
  const row = await b.commit();
  assert.equal(row.step, "implement.harness_commit");
  assert.equal(row.undeclared, undefined);
  assert.deepEqual(row.record_only_steps, [NEW_STEP]);
  assert.deepEqual(b.committed(), [LEDGER, SOURCE]);
  assert.equal(b.repo.git("show", `HEAD:${LEDGER}`), withRow.trim());
  assert.equal(b.repo.git("status", "--porcelain"), "");
});

test("W1-T17683 criterion 1: a row added in a later turn, for the step the first commit added, is committed", async (t) => {
  const b = build(t);
  b.write(SOURCE, EMITS_NEW);
  await b.commit();
  b.write(LEDGER, withRow);
  const row = await b.commit();
  assert.equal(row.step, "implement.harness_commit");
  assert.deepEqual(row.record_only_steps, [NEW_STEP]);
  assert.deepEqual(b.committed(), [LEDGER, SOURCE]);
});

test("W1-T19431 criterion 4: an author build still refuses to add a writeOnly entry", async (t) => {
  await leavesBaselineOut(t, edited((doc) => { doc.writeOnly.push(NEW_STEP); }), /adds zz\.author_new_step to "writeOnly"/);
  // A good row does not carry a loosening in with it.
  await leavesBaselineOut(t, edited((doc) => { doc.recordOnly[NEW_STEP] = REASON; doc.writeOnly.push("zz.more_debt"); }),
    /adds zz\.more_debt to "writeOnly"/);
});

test("W1-T17683: the ledger alone, refused, keeps today's refusal and names the judge's reason", async (t) => {
  const b = build(t);
  b.write(LEDGER, edited((doc) => { doc.writeOnly.push(NEW_STEP); }));
  const row = await b.commit();
  assert.equal(row.step, "implement.harness_commit_refused");
  assert.equal(row.reason, OUTSIDE);
  assert.deepEqual(row.undeclared, [LEDGER]);
  assert.match((row.ledger_edit_refused as string[])[0]!, /the debt list only shrinks/);
  assert.equal(b.repo.git("rev-parse", "HEAD"), b.base);
});

test("W1-T17683: a row for a step this diff does not add is refused", async (t) => {
  await leavesBaselineOut(t, edited((doc) => { doc.recordOnly["zz.main_step"] = REASON; }), /zz\.main_step is already in src\/ on main/);
  await leavesBaselineOut(t, edited((doc) => { doc.recordOnly["zz.nowhere"] = REASON; }), /zz\.nowhere does not appear in src\/ at this head/);
});

test("W1-T17683: a row for a step only an undeclared, uncommitted source emits is refused", async (t) => {
  const b = build(t);
  b.write(SOURCE, "export {};\n");
  b.write("src/lib/other.ts", EMITS_NEW);
  b.write(LEDGER, withRow);
  const row = await b.commit();
  assert.deepEqual(row.undeclared, [LEDGER, "src/lib/other.ts"]);
  assert.match((row.ledger_edit_refused as string[])[0]!, /does not appear in src\/ at this head/);
  assert.deepEqual(b.committed(), [SOURCE]);
});

test("W1-T17683: a row whose declared source the build deleted is refused", async (t) => {
  const b = build(t);
  b.write(SOURCE, EMITS_NEW);
  await b.commit();
  rmSync(join(b.repo.dir, SOURCE));
  b.write(LEDGER, withRow);
  const row = await b.commit();
  assert.deepEqual(row.undeclared, [LEDGER]);
  assert.match((row.ledger_edit_refused as string[])[0]!, /does not appear in src\/ at this head/);
});

test("W1-T17683: an empty reason is refused", async (t) => {
  await leavesBaselineOut(t, edited((doc) => { doc.recordOnly[NEW_STEP] = "  "; }), /has an empty reason/);
});

test("W1-T19431 criterion 5: an author build still refuses to remove or reword a main recordOnly row", async (t) => {
  await leavesBaselineOut(t, edited((doc) => { doc.recordOnly[NEW_STEP] = REASON; delete doc.recordOnly[MAIN_ROW]; }), /removes or rewords main's entries/);
  await leavesBaselineOut(t, edited((doc) => { doc.recordOnly[NEW_STEP] = REASON; doc.writeOnly.shift(); }), /removes or rewords main's entries/);
  // Main holds this row although no source on main emits its step, so the shared judge alone would admit the rewording.
  await leavesBaselineOut(t, edited((doc) => { doc.recordOnly[MAIN_ROW] = "reworded"; }), /removes or rewords main's entries/,
    `log("${MAIN_ROW}", {});\n`);
});

test("W1-T17683: an edit that cannot be read, or changes no entry, is left out", async (t) => {
  const b = build(t);
  b.write(LEDGER, MAIN_TEXT.trimEnd());
  const reformatted = await b.commit();
  assert.deepEqual([reformatted.reason, reformatted.undeclared, reformatted.ledger_edit_refused], [OUTSIDE, [LEDGER], undefined]);

  b.write(LEDGER, withRow);
  b.repo.git("update-ref", "-d", "refs/remotes/origin/main");
  const unread = await b.commit();
  assert.equal(unread.reason, OUTSIDE);
  assert.match((unread.ledger_edit_refused as string[])[0]!, /could not read the edit to judge it/);

  rmSync(join(b.repo.dir, LEDGER));
  symlinkSync("../src/lib/a.ts", join(b.repo.dir, LEDGER));
  const link = await b.commit();
  assert.equal(link.reason, OUTSIDE);
  assert.match((link.ledger_edit_refused as string[])[0]!, /is not a regular file/);
});

test("W1-T17683 invariant: another undeclared file is still refused", async (t) => {
  const alone = build(t);
  alone.write("docs/n.txt", "edited\n");
  assert.deepEqual(await alone.commit(), { step: "implement.harness_commit_refused", subject_source: "worker-authored",
    reason: OUTSIDE, undeclared: ["docs/n.txt"] });

  // Beside an admitted row, the other files stay out, another baseline among them.
  const beside = build(t);
  beside.write(SOURCE, EMITS_NEW);
  beside.write(LEDGER, withRow);
  beside.write("docs/n.txt", "edited\n");
  beside.write("scripts/bound-kind-baseline.json", "{}\n");
  const row = await beside.commit();
  assert.deepEqual(row.undeclared, ["docs/n.txt", "scripts/bound-kind-baseline.json"]);
  assert.deepEqual(beside.committed(), [LEDGER, SOURCE]);
});

test("W1-T17683: a fix round's commit does not admit the row; its own judge at push does", async (t) => {
  const b = build(t);
  b.write(SOURCE, EMITS_NEW);
  b.write(LEDGER, withRow);
  const row = await b.commit({ prTaskId: "W1-T1" });
  assert.deepEqual(row.undeclared, [LEDGER]);
  assert.equal(row.ledger_edit_refused, undefined);
});

const DEBT = MAIN.writeOnly[0]!;
const withoutDebt = edited((doc) => { doc.writeOnly = doc.writeOnly.filter((step) => step !== DEBT); });
const EMITS_DEBT = `log("${DEBT}", {});\n`;
const READS_DEBT = `export const reads = (row) => row.step === "${DEBT}";\n`;

test("W1-T19431 criterion 1: an author build retires a debt entry its own change gives a reader", async (t) => {
  const b = build(t);
  b.write(SOURCE, EMITS_DEBT);
  await b.commit();
  b.write("src/lib/other.ts", READS_DEBT);
  b.write(LEDGER, withoutDebt);
  const row = await b.commit({ declaredPaths: [SOURCE, "src/lib/other.ts"] });
  assert.equal(row.step, "implement.harness_commit");
  assert.equal(row.undeclared, undefined);
  assert.deepEqual(row.removed_debt_steps, [DEBT]);
  assert.deepEqual(b.committed(), [LEDGER, SOURCE, "src/lib/other.ts"]);
  assert.equal(b.repo.git("show", `HEAD:${LEDGER}`), withoutDebt.trim());
  assert.equal(b.repo.git("status", "--porcelain"), "");
});

test("W1-T19431 criterion 2: a debt removal whose step stays write-only is still refused", async (t) => {
  await leavesBaselineOut(t, withoutDebt, /removes or rewords main's entries/, EMITS_DEBT);
  await leavesBaselineOut(t, withoutDebt, /removes or rewords main's entries/, EMITS_DEBT + READS_DEBT);
  await leavesBaselineOut(t, withoutDebt, /removes or rewords main's entries/, READS_DEBT);
});

test("W1-T19431 criterion 3: a reader the commit leaves out does not admit a debt removal", async (t) => {
  const b = build(t);
  b.write(SOURCE, EMITS_DEBT);
  b.write("src/lib/other.ts", READS_DEBT);
  b.write(LEDGER, withoutDebt);
  const row = await b.commit();
  assert.deepEqual(row.undeclared, [LEDGER, "src/lib/other.ts"]);
  assert.match((row.ledger_edit_refused as string[]).join("\n"), /removes or rewords main's entries/);
  assert.equal(row.removed_debt_steps, undefined);
  assert.deepEqual(b.committed(), [SOURCE]);
});

test("W1-T19431 criterion 7: the shared ledger judge still admits a debt removal with no reader", () => {
  assert.deepEqual(judgeWriteOnlyBaselineEdit({ before: MAIN_TEXT, after: withoutDebt, main: MAIN_TEXT, presence: new Map() }),
    { kind: "admitted", removedDebt: [DEBT], removedRecordOnly: [], recordedSteps: [] });
});
