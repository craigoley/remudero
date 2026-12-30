import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { runGardenAsync, type GardenerDeps, type GardenLandOpts } from "#src/lib/gardener.js";
import { standingPullRequestCommit } from "#src/lib/main-history.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { citedPullRequests, REDESIGN_JUDGED_STEP, redesignGardenSpec } from "#src/lib/redesign-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const ID = "W1-T100";
const SHARD = `plan/tasks.d/${ID}-example.yaml`;
const SOURCE = "src/lib/example.ts";
const OTHER = "src/lib/other.ts";
const TEST = "test/example.test.ts";
const NOW = fixedClock(Date.parse("2026-12-30T12:00:00Z"));

interface Refusal { criterion: number; class?: string; evidence: string }
const pointer = ({ criterion, class: name = "premise-rotted", evidence }: Refusal) => [
  `  # refusal-amendment (${ID}, run run-example, 2026-12-30T08:00:00.000Z): the worker refused criterion ${criterion} [${name}] — proposed close-unbuilt`,
  `  #   worker evidence: ${evidence}`,
];
const HELD = "  #   this task is held from dispatch until its record changes; an Architect must make the change above";

/** A task with two criteria that only its own tests could prove, held by these refusals. */
const record = (refusals: readonly Refusal[]) => [
  `- id: ${ID}`,
  "  title: repair the assignment", "  repo: remudero", "  type: implement", "  verify: auto", "  risk: low", "  priority: 1.3",
  ...refusals.flatMap(pointer), HELD,
  "  status: queued", "  attempts: 1", "  files:", `    - ${SOURCE}`, `    - ${TEST}`,
  "  acceptance:",
  ...[1, 2].flatMap((n) => [`    - claim: claim ${n} holds`, `      proof: "unit test: ${ID} criterion ${n}"`]),
  "",
].join("\n");

interface Commit { subject: string; path?: string; onMain?: boolean }
const PR = 123;
const MERGED: Commit = { subject: `fix: repair the assignment (#${PR})` };
const LINK = `[PR #${PR}](https://github.com/acme/remudero/pull/${PR})`;
const BOTH: Refusal[] = [{ criterion: 1, evidence: `Merged ${LINK} already repaired it.` }, { criterion: 2, evidence: "The same repair keeps the routing." }];

/** One redesign pass over the held task, whose Architect answers RETIRE, on a main that holds `commits`. */
async function pass(t: TestContext, refusals: readonly Refusal[], commits: readonly Commit[]) {
  const { dir: root } = gitRepo({ scope: t, seedCommit: false, kind: "redesign-overtaken" });
  for (const dir of ["plan/tasks.d", "src/lib", "test", "state"]) mkdirSync(join(root, dir), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args],
    { cwd: root, encoding: "utf8", stdio: "pipe" });
  const commit = ({ subject, path = SOURCE, onMain = true }: Commit) => {
    writeFileSync(join(root, path), `export const last = ${JSON.stringify(subject)};\n`);
    git("add", "plan", "src", "test");
    git("commit", "--quiet", "-m", subject);
    if (onMain) git("update-ref", "refs/remotes/origin/main", "HEAD");
  };
  writeFileSync(join(root, SHARD), record(refusals));
  commit({ subject: "file the task" });
  commits.forEach(commit);

  const landed: GardenLandOpts[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const deps: GardenerDeps = {
    repoRoot: root, stateDir: join(root, "state"), clock: NOW, seed: 1, mergedPlanLint: () => undefined,
    log: (step, fields) => { rows.push({ step, ...fields }); },
    openWorkspace: () => ({ root, land: (opts) => { landed.push(opts); return "https://example.test/pull/100"; }, dispose: () => {} }),
  };
  const task = () => parseTasksFromYaml(readFileSync(join(root, SHARD), "utf8"), SHARD)[0]!;
  const filed = task();
  await runGardenAsync(redesignGardenSpec(deps, {
    plan: () => ({ open: [filed], all: [filed], shards: new Map([[ID, SHARD]]) }),
    judgeText: async () => `REDESIGN: ${JSON.stringify({ verdict: "retire", retirement: "closed", reason: `#${PR} already did it.` })}`,
  }), deps);
  return { retirement: task().retirement, landed, root, verdict: rows.find((row) => row.step === REDESIGN_JUDGED_STEP) };
}

const RETIRES: Record<string, Refusal[]> = {
  "linked by its address": BOTH,
  "named by its number for each criterion": [1, 2].map((criterion) => ({ criterion, evidence: `PR #${PR} already does it at \`${SOURCE}:1\`.` })),
};
for (const [how, refusals] of Object.entries(RETIRES)) {
  test(`W1-T20052 a task whose work a merged pull request did is retired without asking a person: ${how}`, async (t) => {
    const { retirement, landed } = await pass(t, refusals, [MERGED]);
    assert.equal(retirement, "closed");
    assert.match(landed[0]!.body, /refused every criterion as premise-rotted and cites #123, which is on origin\/main \([a-f0-9]{12}\) and changed src\/lib\/example\.ts\./);
  });
}

const ASKS: Record<string, [Refusal[], Commit[]]> = {
  "the worker cites no pull request": [[1, 2].map((criterion) => ({ criterion, evidence: "Nothing here is left to change." })), [MERGED]],
  "one criterion was not refused": [BOTH.slice(0, 1), [MERGED]],
  "one criterion was refused for another reason": [[BOTH[0]!, { ...BOTH[1]!, class: "needs-operator-input" }], [MERGED]],
  "the pull request is not on main": [BOTH, [{ ...MERGED, onMain: false }]],
  "the pull request changed only a test the task declares": [BOTH, [{ ...MERGED, path: TEST }]],
  "the pull request changed a source file the task does not declare": [BOTH, [{ ...MERGED, path: OTHER }]],
  "a later commit reverted the pull request": [BOTH, [MERGED, { subject: `Revert "${MERGED.subject}" (#124)`, path: OTHER }]],
  "the number is another repository's": [[{ criterion: 1, evidence: `[PR #${PR}](https://github.com/acme/remudero-ops/pull/${PR}) did it.` }, BOTH[1]!], [MERGED]],
};
for (const [why, [refusals, commits]] of Object.entries(ASKS)) {
  test(`W1-T20052 the redesign step still asks a person when ${why}`, async (t) => {
    const { retirement, landed, verdict } = await pass(t, refusals, commits);
    assert.deepEqual([retirement, landed], [undefined, []]);
    assert.deepEqual([verdict?.outcome, verdict?.reason], ["refused", "origin/main does not confirm the task is done or overtaken"]);
  });
}

test("W1-T20052 only the task's own repository's pull requests count as cited", () => {
  const text = `see acme/remudero-ops#7, core#8, #9, #9 and ${LINK}; [#10](https://github.com/acme/remudero-ops/pull/10)`;
  assert.deepEqual(citedPullRequests(text, "remudero"), [PR, 9]);
  const elsewhere = ["https://github.com.example.test/acme", "https://example.test/github.com/acme", "https://evilgithub.com/acme", "https://["];
  assert.deepEqual(citedPullRequests(elsewhere.map((host) => `${host}/remudero/pull/12`).join(" "), "remudero"), [], "only GitHub's own address counts");
});

test("W1-T20052 a pull request stands on main by its own title, until a commit names its revert", async (t) => {
  const { root } = await pass(t, BOTH, [{ subject: `follow up (#125)\n\n* ${MERGED.subject}` }]);
  const on = (pr: number) => standingPullRequestCommit(root, "refs/remotes/origin/main", pr);
  assert.equal(await on(PR), undefined, "another pull request that lists it in its message is not its merge");
  const merged = await on(125);
  assert.deepEqual(merged?.files, [SOURCE]);
  execFileSync("git", ["-c", "user.name=f", "-c", "user.email=f@example.test", "commit", "--quiet", "--allow-empty", "-m", `revert(main): revert ${merged!.sha.slice(0, 12)}, a red merge`], { cwd: root });
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: root });
  assert.equal(await on(125), undefined, "a revert that names the commit");
  await assert.rejects(standingPullRequestCommit(root, "refs/heads/absent", PR), /refs\/heads\/absent/);
});
