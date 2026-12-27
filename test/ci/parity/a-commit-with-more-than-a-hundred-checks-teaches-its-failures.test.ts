/**
 * GitHub lists a commit's checks a hundred at a time, and a core commit carries more than that since the coverage lane
 * went to 24 shards on 2026-12-22. The daily CI lesson pass called every such commit unreadable, and the gate gardener
 * judged it on its first hundred checks.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { collectCiFailureCorpus, rollupAtSha } from "#src/lib/ci-failure-corpus.js";
import { readCiPrGraphql } from "#src/lib/ci-learning-graphql.js";

type Node = Record<string, unknown>;
const check = (name: string, conclusion = "SUCCESS"): Node =>
  ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion, startedAt: "2026-12-27T00:00:00Z" });
const hundred = Array.from({ length: 100 }, (_, i) => check(`shard ${i}`));
const contexts = (nodes: Node[], after?: string) =>
  ({ statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: after !== undefined, endCursor: after ?? "end" } } } });
const commitPage = (commits: Array<{ oid: string }>) => ({ data: { repository: { pullRequest: { headRefName: "run-x",
  commits: { nodes: commits.map((commit) => ({ commit })), pageInfo: { hasNextPage: false, endCursor: null } } } } } });

/** The answers: the commits, and what follows each cursor. An unknown cursor answers with no commit. */
function pagedCommits(commits: Array<{ oid: string }>, pages: Record<string, unknown>) {
  const asked: string[][] = [];
  return { asked, read: async (args: string[]) => {
    asked.push(args);
    if (!args.some((arg) => arg.startsWith("oid0="))) return commitPage(commits);
    const repository: Record<string, unknown> = {};
    for (const arg of args) {
      const cursor = /^after(\d+)=(.*)$/.exec(arg);
      if (cursor) repository[`c${cursor[1]}`] = pages[cursor[2]!] ?? null;
    }
    return { data: { repository } };
  } };
}

test("CI learning pairs a failure that GitHub lists after a commit's first hundred checks with its repair", async () => {
  const listed = pagedCommits([{ oid: "red", ...contexts(hundred, "red-2") }, { oid: "green", ...contexts(hundred, "green-2") }],
    { "red-2": contexts([check("commitlint", "FAILURE")]), "green-2": contexts([check("commitlint")]) });
  const commits = await readCiPrGraphql("acme", "repo", 7, listed.read);
  const corpus = collectCiFailureCorpus({ prs: [{ number: 7, commits }] });
  assert.deepEqual(corpus.pairs.map((pair) => [pair.gate, pair.state, pair.redSha, pair.greenSha]), [["commitlint", "repaired", "red", "green"]]);
  assert.deepEqual([corpus.status, corpus.unreadableShas], ["populated", []]);
  assert.equal(listed.asked.length, 2, "one request reads the second page of both commits");
});

test("CI learning reads a third page, and leaves out only the commit whose next page can't be read", async () => {
  const listed = pagedCommits(
    [{ oid: "long", ...contexts(hundred, "long-2") }, { oid: "lost", ...contexts(hundred, "lost-2") }, { oid: "loop", ...contexts(hundred, "loop-2") },
      { oid: "none", ...contexts(hundred, "none-2") }],
    { "long-2": contexts(hundred, "long-3"), "long-3": contexts([check("last", "FAILURE")]),
      "loop-2": contexts(hundred, "loop-3"), "loop-3": contexts(hundred, "loop-2"), "none-2": { statusCheckRollup: null } });
  const commits = await readCiPrGraphql("acme", "repo", 7, listed.read);
  assert.deepEqual(commits.map(({ sha, rollup }) => [sha, rollup?.length]), [["long", 201], ["lost", undefined], ["loop", undefined], ["none", undefined]]);
  assert.equal(listed.asked.length, 3);
  await assert.rejects(readCiPrGraphql("acme", "repo", 7, async (args) =>
    args.some((arg) => arg.startsWith("oid0=")) ? { errors: [{ message: "denied" }] } : listed.read(args)), /GraphQL errors/);
});

test("a commit's rollup holds the failed check that GitHub lists on the second page", () => {
  const run = (id: number, name: string, conclusion = "success") => ({ id, name, status: "completed", conclusion });
  const first = Array.from({ length: 100 }, (_, i) => run(1000 - i, `shard ${i}`));
  const read = (second: unknown[]) => rollupAtSha("acme", "repo", "head", ([, path]) =>
    !path!.includes("/check-runs") ? { statuses: [] } : { total_count: 101, check_runs: path!.includes("&page=2") ? second : first });
  const rollup = read([run(1, "commitlint", "failure")]);
  assert.equal(rollup?.length, 101);
  assert.equal(rollup?.find((entry) => entry.name === "commitlint")?.conclusion, "FAILURE");
  assert.equal(read([]), undefined, "a listing that ends short of GitHub's count is unreadable, never a rollup");
});
