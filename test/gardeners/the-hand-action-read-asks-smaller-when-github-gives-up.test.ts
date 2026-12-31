import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { readOperatorInterventions } from "#src/lib/fix-lane-gardener.js";
import { ghShim, type GhShimRoute } from "#test/helpers/gh-shim.js";

const SHA = (c: string) => c.repeat(40), AT = "2026-11-30T10:00:00Z";
const SOURCES = { owner: "acme", repo: "remudero" };
/** Only a question about more than one pull request holds this text. */
const SEVERAL = "} p";
const GAVE_UP = { stderr: "gh: HTTP 502", exit: 1 };

async function readWith(t: TestContext, routes: GhShimRoute[], prs: number[]) {
  const shim = ghShim([...routes, { when: "", stderr: "unexpected gh call", exit: 1 }], { kind: "hand-action-gh" });
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const saved = process.env.PATH;
  process.env.PATH = `${shim.dir}:${saved}`;
  try { return { read: await readOperatorInterventions(SOURCES, prs, 0), calls: shim.calls() }; } finally { process.env.PATH = saved; }
}
const handPushed = (pr: number): GhShimRoute => ({ when: `{ p${pr}:pullRequest`, stdout: JSON.stringify({ data: { repository: { [`p${pr}`]: {
  author: { login: "remudero-fleet" }, state: "OPEN", commits: { nodes: [{ commit: { oid: SHA(String(pr)), committedDate: AT, message: "fix",
    parents: { totalCount: 1, nodes: [{ oid: SHA("f") }] }, author: { user: { login: "craigoley" } } } }] } } } } }) });
const listed = (nodes: object[]) => JSON.stringify({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: "e" }, nodes } } } });

test("the hand actions are read in smaller questions when GitHub gives up on a large one", async (t) => {
  const { read, calls } = await readWith(t, [{ when: SEVERAL, ...GAVE_UP }, ...[1, 2, 3, 4, 5].map(handPushed),
    { when: "first:100,", ...GAVE_UP }, { when: "first:50,", stdout: listed([]) }], [1, 2, 3, 4, 5]);
  assert.ok(read.ok, JSON.stringify(read));
  assert.deepEqual(read.interventions.map(i => i.pr), [1, 2, 3, 4, 5], "each pull request once");
  assert.deepEqual(calls.map(c => c.match(/ p?\d*:?pullRequests?\((?:number|first):/g)!.length), [5, 2, 1, 2, 1, 2, 1, 2, 1, 1, 1, 1], "the size grows again after each answer");
  assert.ok(calls.every(c => !/\b(?:additions|deletions)\b/.test(c)), "no question asks GitHub for a diff of every commit");
});

test("the changed files of hand builds are read in smaller questions too", async (t) => {
  const byHand = (number: number) => ({ number, headRefName: `run-unfiled-${number}`, author: { login: "craigoley" }, createdAt: AT, state: "OPEN" });
  const files = (pr: number): GhShimRoute => ({ when: `{ p${pr}:pullRequest(number:${pr}) { files`,
    stdout: JSON.stringify({ data: { repository: { [`p${pr}`]: { files: { nodes: [{ path: "src/lib/sweep.ts" }] } } } } }) });
  const { read } = await readWith(t, [{ when: "first:100,", stdout: listed([byHand(8), byHand(9)]) }, { when: SEVERAL, ...GAVE_UP }, files(8), files(9)], []);
  assert.deepEqual(read.ok && read.interventions.map(i => [i.pr, i.kind]), [[8, "unfiled-pr"], [9, "unfiled-pr"]]);
});

test("a hand action read that fails says what GitHub said, and asks once when a smaller question can't help", async (t) => {
  const failing = (stderr: string) => readWith(t, [{ when: "", stderr, exit: 1 }], [1, 2, 3, 4]);
  const down = await failing("gh: HTTP 502");
  assert.deepEqual(down.read, { ok: false, reason: "gh: HTTP 502" }, "not the query the command quotes first");
  assert.equal(down.calls.length, 3, "four, two and one");
  for (const refused of ["gh: Bad credentials (HTTP 401)", "gh: API rate limit exceeded"]) {
    const { read, calls } = await failing(refused);
    assert.deepEqual([read, calls.length], [{ ok: false, reason: refused }, 1]);
  }
});
