import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { deriveStatus, type PrRef } from "#src/lib/status.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { moveWorld, PUBLIC, record, shard } from "#test/helpers/plan-move-world.js";

const ID = "W1-T42";
const CODE = "src/example.ts";
const PLAN_TEXT = "MASTER-PLAN.md";

async function readCredit(t: TestContext, files: string[], declared: string, source: "recent" | "search") {
  const yaml = record(ID, `  files: [${declared}]\n`);
  const world = moveWorld(t, { [ID]: yaml });
  const pr: PrRef = { number: 42, state: "MERGED", headRefName: `run-${ID}-1795000000000`, url: `https://github.com/${PUBLIC}/pull/42` };
  const projection = deriveStatus(parseTasksFromYaml(yaml, shard(ID))[0]!, {
    ledgerPath: join(world.root, "ledger.ndjson"),
    github: fakeGitHub({ findMergedByHeadBranch: () => [pr], changedFiles: () => files }),
  });
  const filePage = (start: number, length: number) => ({
    totalCount: files.length,
    pageInfo: { hasNextPage: start + length < files.length, endCursor: start + length < files.length ? "next" : null },
    nodes: files.slice(start, start + length).map(path => ({ path })),
  });
  const move = await world.run(false, { graphql: async query => {
    if (query.includes(`pullRequest(number:${pr.number})`)) {
      assert.ok(query.includes('after:"next"'));
      return { data: { public: { pullRequest: { files: filePage(100, 100) } } } };
    }
    const answer = world.answer(query) as { data: { public: { merged: { totalCount: number; nodes: unknown[] } }; byBranch: unknown } };
    const row = { ...pr, body: "", mergeCommit: { oid: world.main("public") }, repository: { databaseId: 42, nameWithOwner: PUBLIC },
      ...(query.includes("mergeCommit{oid} files(") ? { files: filePage(0, 100) } : {}) };
    if (source === "recent") {
      answer.data.public.merged.nodes.unshift(row);
      answer.data.public.merged.totalCount++;
    } else if (query.includes(`head:run-${ID}-`)) {
      answer.data.byBranch = { issueCount: 1, pageInfo: { hasNextPage: false }, nodes: [row] };
    }
    return answer;
  } });
  assert.equal(move.status, 0, move.lines.join("\n"));
  return { move, projection };
}

test("W1-T14597: a plan only run branch pr is not credit in either reader", async t => {
  for (const source of ["recent", "search"] as const) {
    const { move, projection } = await readCredit(t, [shard(ID)], CODE, source);
    assert.equal(projection.merged, false);
    assert.equal(move.out.step, "copy", move.lines.join("\n"));
  }
});

test("W1-T14597: a run branch pr with a declared code file still credits", async t => {
  const files = [...Array.from({ length: 100 }, (_, i) => shard(`W1-T${100 + i}`)), CODE];
  for (const source of ["recent", "search"] as const) {
    const { move, projection } = await readCredit(t, files, CODE, source);
    assert.equal(projection.merged, true);
    assert.equal(move.out.step, "none", move.lines.join("\n"));
    assert.deepEqual(move.out.refusals, [{ id: ID, reason: "merged" }]);
  }
});

test("a run branch pr delivering its declared plan text credits in both readers", async t => {
  const { move, projection } = await readCredit(t, [PLAN_TEXT], PLAN_TEXT, "recent");
  assert.equal(projection.merged, true);
  assert.deepEqual(move.out.refusals, [{ id: ID, reason: "merged" }]);
});
