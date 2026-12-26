/**
 * Review lets a pull request take rows out of scripts/bound-kind-baseline.json outside its task's files.
 *
 * The file lists old exceptions to a rule and may only shrink. The commit and the push already admitted such a removal, and
 * review then refused the same pull request for it, which cost a scope amendment and another round.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import { canonicalScopeRefusal } from "#scripts/acceptance-author-gate.mjs";
import type { SelfServeGit } from "#src/lib/baseline-self-serve.js";
import { admittedOutsideScope } from "#src/lib/review-scope-admission.js";
import { SHRINKING_LIST_PATHS } from "#src/lib/sweep.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const LIST = "scripts/bound-kind-baseline.json";
const REAL = readFileSync(join(REPO_ROOT, LIST), "utf8");
const rows = (text: string): string[] => (JSON.parse(text) as { grandfathered: string[] }).grandfathered;
/** The real list with other rows, in the file's own layout. */
const withRows = (next: string[], over: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ ...JSON.parse(REAL), grandfathered: next, ...over }, null, 2)}\n`;
const BASE = withRows(rows(REAL));

/** Review's own scope check of a pull request that changes src/a.ts and the list; `after` undefined deletes the list. */
async function judged(after: string | undefined, { files = ["src/a.ts"], beside = [] as string[] } = {}) {
  const diffPaths = ["src/a.ts", LIST, ...beside];
  const git: SelfServeGit = async (args) => {
    const text = args[1] === `base:${LIST}` ? BASE : args[1] === `head:${LIST}` ? after : undefined;
    if (args[0] !== "show" || text === undefined) throw new Error(`fatal: ${args.join(" ")} is not there`);
    return text;
  };
  const { paths, notes } = await admittedOutsideScope({ files, diffPaths, mergeBase: "base", headSha: "head", git });
  const refusal = canonicalScopeRefusal("W1-T1", { outcome: "found", files }, diffPaths.filter((path) => !paths.has(path)), false);
  return { notes, refused: refusal?.message.match(/"[^"]+"/g) ?? [] };
}

test("review admits a pull request that only takes rows out of the bound-kind list", async () => {
  for (const kept of [rows(BASE).slice(1), rows(BASE).filter((_, i) => i !== 2 && i !== 5)]) {
    assert.deepEqual(await judged(withRows(kept)), { notes: [`rows taken out of a shrinking list admitted: ${LIST}`], refused: [] });
  }
});

test("review still refuses any other edit of the bound-kind list, and any other path beside a removal", async () => {
  const kept = rows(BASE).slice(1);
  const edits: Array<[string, string]> = [
    ["a row added", withRows([...rows(BASE), "src/a.ts:NEW_LIMIT"])],
    ["a row added beside a removal", withRows([...kept, "src/a.ts:NEW_LIMIT"])],
    ["a row changed", withRows(["src/a.ts:NEW_LIMIT", ...kept])],
    ["two rows swapped", withRows([kept[1]!, kept[0]!, ...kept.slice(2)])],
    ["another field changed beside a removal", withRows(kept, { capturedAt: "2026-12-26" })],
    ["no JSON", BASE.slice(0, 200)],
  ];
  for (const [name, after] of edits) {
    assert.deepEqual(await judged(after), { notes: [`edit of ${LIST} not admitted: it does more than take rows out`], refused: [`"${LIST}"`] }, name);
  }
  const deleted = await judged(undefined);
  assert.deepEqual([deleted.refused, deleted.notes.length], [[`"${LIST}"`], 1], "a deleted list is no removal of rows");
  assert.match(deleted.notes[0]!, /^edit of scripts\/bound-kind-baseline\.json unread: /);
  assert.deepEqual((await judged(withRows(kept), { beside: ["docs/x.md"] })).refused, ['"docs/x.md"'], "the removal opens no other path");
});

test("a list that the task declares is left to its files, and only this one list may shrink", async () => {
  assert.deepEqual(await judged(withRows([]), { files: ["src/a.ts", LIST] }), { notes: [], refused: [] });
  assert.deepEqual(SHRINKING_LIST_PATHS, [LIST]);
});
