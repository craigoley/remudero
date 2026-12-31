/**
 * W1-T18934: a thread that reads the board held the whole text of every closed pull request, although its readers look only
 * for marker lines and task ids. MEASURED 2026-12-25 on 700 of core's pull requests: 103 MiB per thread for core's 24,892.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { boardReaderRow, createBoardSnapshotCache, createBoardSnapshotReader } from "#src/lib/board-snapshot-cache.js";
import { inboxBoardReferents } from "#src/lib/inbox-board-referents.js";
import { snapshotGithub } from "#src/lib/now-view.js";
import type { BoardPrRest } from "#src/lib/open-prs-rest.js";
import { indexProseNamedTaskIds, prOwningTaskIds, runBranchClaimGap, type StatusProjection } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { extractTaskTrailerId } from "#src/lib/untasked-review.js";

const STAMP = new Date(Date.now() - 60_000).toISOString();
const FILLER = "What this changes and why, in many words → ".repeat(60);
/** Texts whose markers a careless cut would lose, invent or reorder. */
const BODIES: readonly string[] = [
  `${FILLER}\n\nRemudero-Task: W1-T1\n`,
  `Remudero-Task: W1-T2  \r\n${FILLER}\r\nRemudero-Task: W1-T3\r\n`,
  `${FILLER}\nRemudero-Task:\n\n  CONSOLE-T4\n${FILLER}`,
  `${FILLER} W1-T5 and W1-T55, see W1-T5.\nRemudero-Task:`,
  `${FILLER}\nRemudero-Task: W1-T6 and more words\n`,
  `${FILLER}\n Remudero-Task: W1-T7\nnot at the start: Remudero-Task: W1-T8`,
  `${FILLER}\nResolves feedback \`fb-1798000000000-abcdef\`\n${FILLER}`,
  `Resolves feedback one\n${FILLER}\nResolves feedback two\r\nRemudero-Task: SITE-T9`,
  `${FILLER}\rResolves feedback \`fb-1798000000000-abcdef\``,
  `${FILLER}\u2028Remudero-Task: W1-T10\u2028`,
  FILLER,
  "",
  "W1-T11",
];
const row = (number: number, body: string): BoardPrRest => ({
  number, url: `https://github.com/o/r/pull/${number}`, state: "MERGED", headRefName: `fix/${number}`, headRefOid: `sha-${number}`,
  body, title: `pr ${number}`, autoMergeRequest: null, updatedAt: STAMP,
});
const ROWS = BODIES.map((body, i) => row(i + 1, body));

function board(t: { after: (fn: () => void) => void }, rows: BoardPrRest[]): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}board-text-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cache = createBoardSnapshotCache(dir, "o", "r");
  assert.equal(cache.commitClosed(rows), true);
  assert.equal(cache.commitIssues([]), true);
  return dir;
}

test("W1-T18934 criterion 1: a thread that reads the board holds only the marker lines and task ids of a closed pull request's text", async (t) => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const settledHeap = async (): Promise<number> => {
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      gc();
    }
    return process.memoryUsage().heapUsed;
  };
  const count = 3_000;
  // One kept part each: a match that is joined to nothing is still a slice of the whole text.
  const dir = board(t, Array.from({ length: count }, (_, i) => row(i + 1, `${FILLER}${i}\nRemudero-Task: SITE-T${1_000_000 + i}\n`)));
  const text = count * FILLER.length * 2;
  const before = await settledHeap();
  const rows = createBoardSnapshotReader()(dir, "o", "r").closed!;
  const held = (await settledHeap()) - before;
  assert.equal(rows.get(1)!.body, "Remudero-Task: SITE-T1000000");
  assert.ok(text > 14 * 2 ** 20, `control: the whole text is large (${text} bytes)`);
  assert.ok(held < text / 4, `no kept line pins the text it was cut from (${held} of ${text} bytes)`);
});

test("W1-T18934 criterion 2: every reader of a closed pull request's text finds in the cut text what it finds in the whole one", (t) => {
  const dir = board(t, ROWS);
  const whole = { closed: createBoardSnapshotCache(dir, "o", "r").closedSeed(), issues: new Map() };
  const gateways = [snapshotGithub(dir, "o", "r").github, snapshotGithub(dir, "o", "r", undefined, { read: () => whole }).github];
  const ids = ["W1-T1", "W1-T2", "W1-T3", "CONSOLE-T4", "W1-T5", "W1-T55", "W1-T6", "W1-T7", "W1-T8", "SITE-T9", "W1-T10", "W1-T11"];
  const [cut, full] = gateways.map((github) => {
    const merged = github.listMergedHeadBranches!()!;
    return {
      owners: merged.map((pr) => [pr.number, prOwningTaskIds(pr)]),
      gaps: merged.map((pr) => ids.map((id) => runBranchClaimGap(pr, id) ?? null)),
      named: [...indexProseNamedTaskIds(merged)].sort(([a], [b]) => (a < b ? -1 : 1)),
      trailers: ids.map((id) => (github.findMergedByTrailerAll!(id) ?? []).map((pr) => pr.number)),
      // One feedback line, and only one, resolves an entry (proposeHandRouteFeedback).
      feedback: merged.map((pr) => pr.body!.split("\n").filter((line) => /^Resolves feedback\b/.test(line)).map((line) => line.replace(/\r$/, ""))),
      // The day's report and the repository flow read the trailer without a newline inside it.
      report: merged.map((pr) => [...pr.body!.matchAll(/^Remudero-Task:[ \t]*([A-Za-z0-9._-]+)[ \t]*$/gm)].map((m) => m[1])),
      referents: merged.map((pr) => inboxBoardReferents(new Map(ids.map((id) => [id, { taskId: id, merged: false } as StatusProjection])), [{ ...pr, state: "OPEN" }])),
    };
  });
  assert.deepEqual(cut, full);
  assert.ok(full!.trailers.flat().length >= 6 && full!.named.length >= 6 && full!.feedback.flat().length >= 3, "control: the texts hold markers");
  const cutText = gateways[0]!.listMergedHeadBranches!()!.map((pr) => pr.body!.length).reduce((a, b) => a + b, 0);
  assert.ok(cutText < 1_000, `control: the first gateway reads cut text (${cutText} characters)`);
});

test("W1-T18934 criterion 3: a pull request whose text was cut says so, and one that lost nothing does not", (t) => {
  const { github } = snapshotGithub(board(t, ROWS), "o", "r");
  for (const pr of ROWS) assert.equal(github.prByRef(pr.url)!.bodyCut, pr.body.length > 10 ? true : undefined, JSON.stringify(pr.body.slice(-40)));
  const short = ROWS.at(-1)!;
  assert.equal(boardReaderRow(short), short);
});

test("W1-T18934: the collectors' own cache keeps the whole text", (t) => {
  const rows = createBoardSnapshotCache(board(t, ROWS), "o", "r").closedSeed()!;
  for (const pr of ROWS) assert.deepEqual([rows.get(pr.number)!.body, rows.get(pr.number)!.bodyCut], [pr.body, undefined]);
});

test("W1-T19949 criterion 1: a two-trailer PR body is owned by its last trailer line, as the review judges it", () => {
  const body = BODIES[1];
  const owners = prOwningTaskIds({ headRefName: "fix/2", body });
  assert.deepEqual(owners, ["W1-T3"]);
  assert.equal(owners[0], extractTaskTrailerId(body));
});

test("W1-T19949 criterion 2: a one-trailer PR body keeps the owner it has today", () => {
  assert.deepEqual(prOwningTaskIds({ headRefName: "fix/1", body: BODIES[0] }), ["W1-T1"]);
});

test("W1-T19949 criterion 3: a run-shaped head lists its own task first and a matching body trailer adds nothing", () => {
  const headRefName = "run-W1-T1-1798578428993";
  assert.deepEqual(prOwningTaskIds({ headRefName, body: "Remudero-Task: W1-T2" }), ["W1-T1", "W1-T2"]);
  assert.deepEqual(prOwningTaskIds({ headRefName, body: "Remudero-Task: W1-T1" }), ["W1-T1"]);
});
