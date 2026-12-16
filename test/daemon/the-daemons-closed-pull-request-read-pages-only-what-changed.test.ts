// W1-T17125: a daemon's closed pull request read holds what it has read, so the next one pages only what changed.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { fakePullRequestList } from "#test/helpers/fake-github.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import type { DaemonDeps, DaemonSummary } from "#src/lib/daemon.js";
import { closedUnmergedRunBranchRefs } from "#src/lib/drain.js";

const START = Date.parse("2026-12-16T00:00:00Z");
const branch = (number: number) => `run-W1-T${number}-${START + number}`;

/** 850 closed and merged pull requests, each last updated in the second its number names. */
function listed() {
  const list = fakePullRequestList({ startMs: START, branch });
  for (let number = 1; number <= 850; number++) list.put(number, number, "closed", true);
  return list;
}

/** The reader as daemonCommand hands it to the loop. */
async function daemonReader(t: TestContext, fetch: (args: string[]) => Promise<unknown>): Promise<() => Promise<string>> {
  const root = ownedFixtureDir(t, "closed-pr-delta").dir;
  mkdirSync(join(root, "state"));
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  let ports: DaemonDeps | undefined;
  const stopped: DaemonSummary = { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
  assert.equal(await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
    config: { root, claudeBin: "/bin/true" }, repoRoot: REPO_ROOT, closedRunBranchPrFetch: fetch,
    runDaemon: async (_plan, deps) => { ports = deps; return stopped; },
  }), 0);
  return async () => await ports!.readClosedRunBranchPrs!();
}
const released = (listing: string) => [...closedUnmergedRunBranchRefs(listing)].sort();
const pages = (count: number) => Array.from({ length: count }, (_, i) => `closed:${i + 1}`);

test("W1-T17125 criterion 1: after one complete read the next stops where the held rows begin", async (t) => {
  const gh = listed();
  gh.put(60, 60, "closed", false);
  gh.put(700, 700, "closed", false);
  const read = await daemonReader(t, gh.fetch);
  const first = await read();
  assert.deepEqual(gh.asked(), pages(8), "the first read walks the whole bound");
  assert.deepEqual(released(first), [branch(60), branch(700)].sort());

  const second = await read();
  assert.deepEqual(gh.asked(), ["open:1", "closed:1"], "nothing changed, so one page of each list answers");
  assert.deepEqual(second.split("\n").sort(), first.split("\n").sort(), "with every row it has read");

  for (let number = 900; number < 1_050; number++) gh.put(number, number, "closed", number !== 901);
  const third = await read();
  assert.deepEqual(gh.asked(), ["open:1", "closed:1", "closed:2"], "150 new rows take two pages");
  assert.deepEqual(released(third), [branch(60), branch(700), branch(901)].sort());
});

test("W1-T17125 criterion 2: a row that changed is answered as it is now", async (t) => {
  const gh = listed();
  for (const number of [60, 61, 62]) gh.put(number, number, "closed", false);
  const read = await daemonReader(t, gh.fetch);
  assert.deepEqual(released(await read()), [60, 61, 62].map(branch));
  gh.put(60, 2_000, "closed", true);
  gh.put(61, 2_000, "open", false);
  gh.put(2, 2_000, "closed", false);
  assert.deepEqual(released(await read()), [2, 62].map(branch).sort(), "60 merged, 61 was reopened, 2 closed without merging");
  gh.put(61, 2_100, "closed", false);
  assert.deepEqual(released(await read()), [2, 61, 62].map(branch).sort(), "61 closed again");

  // The newest held update is shared by a whole page: a row changed in that same second sorts after all of them.
  const tied = listed();
  for (let number = 701; number <= 800; number++) tied.put(number, 3_000, "closed", true);
  const readTied = await daemonReader(t, tied.fetch);
  await readTied();
  tied.put(820, 3_000, "closed", false);
  assert.deepEqual(released(await readTied()), [branch(820)], "an equal time does not end the walk");

  // Two refills overlap: the one that started first settles last, with the older row.
  const slow = listed();
  const readSlow = await daemonReader(t, slow.fetch);
  await readSlow();
  slow.put(60, 2_000, "closed", false);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const stale = await slow.fetch(["api", "repos/o/r/pulls?state=closed&per_page=100&page=1"]);
  slow.answers.before = (call) => call === "closed:1" ? gate.then(() => stale) : undefined;
  const older = readSlow();
  await new Promise((resolve) => setImmediate(resolve));
  slow.answers.before = undefined;
  slow.put(60, 2_001, "closed", true);
  assert.deepEqual(released(await readSlow()), []);
  release();
  assert.deepEqual(released(await older), [], "the older row does not replace the newer one, not even in that read's own answer");
  assert.deepEqual(released(await readSlow()), []);
});

test("W1-T17125 criterion 3: an incomplete read releases no branch, and the whole bound is walked when a held row cannot be trusted", async (t) => {
  const gh = listed();
  const read = await daemonReader(t, gh.fetch);
  gh.answers.before = (call) => { if (call === "closed:5") throw new Error("HTTP 502"); return undefined; };
  await assert.rejects(read(), /HTTP 502/);
  gh.answers.before = undefined;
  gh.asked();
  await read();
  assert.deepEqual(gh.asked(), pages(8), "nothing was held from the walk that failed");

  for (let number = 900; number < 1_050; number++) gh.put(number, number, "closed", number !== 901);
  gh.answers.before = (call) => call === "closed:2" ? { message: "rate limited" } : undefined;
  await assert.rejects(read(), /closed pull-request page 2 of .* is not a list/);
  gh.answers.before = undefined;
  gh.asked();
  assert.deepEqual(released(await read()), [branch(901)], "the rows of the failed walk are read again");
  assert.deepEqual(gh.asked(), ["open:1", "closed:1", "closed:2"]);

  gh.put(901, 4_000, "open", false);
  gh.answers.before = (call) => { if (call === "open:1") throw new Error("HTTP 502"); return undefined; };
  assert.deepEqual(released(await read()), [], "with the open list unread the reopened pull request is still not answered as closed");
  assert.deepEqual(gh.asked(), ["open:1", ...pages(8)]);
  gh.answers.before = undefined;

  gh.put(902, 4_001, "closed", false);
  delete gh.pulls.get(902)!.updated_at;
  gh.answers.before = (call) => call === "closed:1" ? [...gh.pulls.values()].filter((pull) => pull.number >= 902 && pull.number < 1_002) : undefined;
  assert.deepEqual(released(await read()), [branch(902)], "a row with no time is answered from this walk");
  assert.deepEqual(gh.asked(), ["open:1", ...pages(8)], "and ends no walk early");
});
