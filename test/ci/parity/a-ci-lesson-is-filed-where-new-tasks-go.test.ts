import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { ciLearningDestination, fileCiLearningInDestination, withDestinationLessons } from "#src/lib/ci-learning-destination.js";
import { runDaemon } from "#src/lib/daemon.js";
import { landCiLearningShardsAsync, landTaskFilesAsync, taskFilesLandingBranchAsync } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { ciLearningRecordVerdict, ciLearningShardYaml, mintCiLearningShards, type CiLearningShardDraft } from "#src/lib/measurement-cadence.js";
import { landOpsPlanTaskFiles } from "#src/lib/plan-gardener.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { drainDetachedSweepActions } from "#src/lib/sweep.js";
import { subsystemsOf } from "#src/lib/task-linter.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildCiLearningCadenceRunner, ciLearningCommand, ciLearningCommandWithDestination, ciLearningDestinationDeps } from "#test/helpers/run-task-test.js";

const PLAN = { owner: "acme", repo: "private-plan" };
const put = (root: string, rel: string, text: string): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const pairs = (pr: number, gate: string) => ({ redSha: `r${pr}`, greenSha: `g${pr}`, pr, gate, state: "repaired" as const, repairFiles: ["src/lib/x.ts"] });
const draftOf = (pr: number, gate: string): CiLearningShardDraft =>
  mintCiLearningShards({ status: "populated", prsScanned: 1, unreadableShas: [], pairs: [pairs(pr, gate)] } as never, []).drafts[0]!;
const window = (pr: number) => ({ prs: [{ number: pr, commits: [
  { sha: `red${pr}`, rollup: [{ name: "ci-gate", conclusion: "FAILURE" }] },
  { sha: `green${pr}`, rollup: [{ name: "ci-gate", conclusion: "SUCCESS" }], changedFiles: ["src/lib/x.ts"] },
] }] });

/** A host whose new tasks go to a private plan, with that plan as a real git origin and checkout. */
function host(t: TestContext, seed: Record<string, string> = {}) {
  const { dir } = ownedFixtureDir(t, "ci-lesson-filing");
  put(dir, "state/plan-destination.json", JSON.stringify({ repository: `${PLAN.owner}/${PLAN.repo}`, kinds: ["task"] }));
  const plan = originWithClone(join(dir, "repos", PLAN.repo), { scope: t, seed: { "plan/tasks.yaml": "[]\n", ...seed } });
  return { dir, plan, at: ciLearningDestination(dir)! };
}

/** The production landing with only GitHub and the plan checks stood in for; `refuse` names a path the checks turn down. */
const landing = (refuse?: RegExp): typeof landOpsPlanTaskFiles => (o, at, inputs, pin) => withLiveWritesAllowed(() => landOpsPlanTaskFiles({
  ...o,
  landTaskFiles: (root, files, opts) => landTaskFilesAsync(root, files, { ...opts, sourceRepository: { owner: "acme", repo: "remudero" },
    gh: (args) => (args[1] === "create" ? "https://github.com/acme/private-plan/pull/1" : "[]") }),
  planPrPreflight: async (_dir, _sha, pr) => refuse?.test(pr.body)
    ? { ok: false, failures: [{ check: "lint-plan", firstLine: "the plan refused it" }], unreadable: [] }
    : { ok: true, failures: [], unreadable: [] },
}, at, inputs, pin));

function filing(dir: string, land = landing()) {
  const minted: string[] = [];
  const released: string[] = [];
  return { minted, released, deps: {
    stateRoot: dir, repoRoot: dir, log: () => {}, land,
    mintTaskId: async (branch: string) => `W1-T${96000 + minted.push(branch)}`,
    releaseTaskId: async (id: string) => released.push(id),
    renderShard: ciLearningShardYaml, recordVerdict: ciLearningRecordVerdict,
  } };
}

/** The scheduled run over `dir`, with only its GitHub window and its public reads stood in for. */
const run = (dir: string, extra: Partial<Parameters<typeof buildCiLearningCadenceRunner>[0]> = {}) => buildCiLearningCadenceRunner({
  root: dir, checkoutRoot: dir, loadWindow: () => window(9801) as never, loadLessons: () => ({ status: "measured", lessons: [] }),
  planOrigins: [], mergedOrigins: () => [], handFixInput: () => ({ rows: [], now: new Date(0) }) as never,
  recordAttempt: () => {}, recordFire: () => {}, ...extra,
})();

test("a lesson lands in the private plan when new tasks go there", async (t) => {
  const h = host(t);
  const f = filing(h.dir);
  const result = await fileCiLearningInDestination([draftOf(9801, "ci-gate"), draftOf(9802, "lint")], h.at, ["ci-learning:9802:lint"], f.deps);
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.filed.map((x) => [x.taskId, x.findingId]), [["W1-T96001", "ci-learning:9801:ci-gate"]]);
  assert.deepEqual(result.skipped, ["ci-learning:9802:lint"], "a finding the plan holds is not filed twice");
  const branch = await taskFilesLandingBranchAsync(PLAN);
  assert.deepEqual(f.minted, [branch], "the id is held by the branch that carries the record");
  const landed = h.plan.origin.git("show", `${branch}:${result.filed[0]!.relPath}`);
  assert.equal(loadPlanFromYaml(`${landed}\n`, "landed").tasks[0]!.origin, "ci-learning:9801:ci-gate");
  // It waits in the shared queue until that pull request merges, so the next run does not file it again.
  assert.deepEqual((await fileCiLearningInDestination([draftOf(9801, "ci-gate")], h.at, [], f.deps)).skipped, ["ci-learning:9801:ci-gate"]);
});

test("a lesson and its own golden verdict pass the size check under the path the plan stores", () => {
  const text = ciLearningShardYaml(draftOf(9801, "CodeQL (javascript/typescript)"), "W1-T96001");
  assert.deepEqual(ciLearningRecordVerdict(text, "plan/tasks.d/W1-T96001-the-gate-refused.yaml"), { ok: true, reason: "" });
  const task = loadPlanFromYaml(text, "plan/tasks.d/W1-T96001-the-gate-refused.yaml").tasks[0]!;
  const another = { ...task, files: [task.files![0]!, "test/fixtures/golden-verdicts/another-case/criteria.yaml"] };
  assert.equal(subsystemsOf(another, undefined, undefined, "the-gate-refused").size, 2, "another case's verdict is still its own concern");
});

test("a draft stuck in the public queue no longer keeps its check from being drafted", async (t) => {
  const h = host(t);
  put(h.dir, "state/ci-learning-pending/plan/tasks.d/W1-T90001-old.yaml", ciLearningShardYaml(draftOf(9001, "ci-gate"), "W1-T90001"));
  const offered: string[][] = [];
  const file = (async (drafts) => (offered.push(drafts.map((d) => d.findingId)), { filed: [], skipped: [], refused: [] })) as typeof fileCiLearningInDestination;
  await run(h.dir, { fileInDestination: file });
  assert.deepEqual(offered, [["ci-learning:9801:ci-gate"]]);
  const f = filing(h.dir);
  assert.equal((await fileCiLearningInDestination([draftOf(9801, "ci-gate")], h.at, [], f.deps)).filed.length, 1);
  assert.equal((await run(h.dir, { fileInDestination: file })).draftCount, 0, "one that waits for the private plan does");
});

test("the daily run records why a lesson was refused and why filing stopped", async (t) => {
  const h = host(t);
  const f = filing(h.dir, landing(/9807/));
  const refusing = await run(h.dir, { loadWindow: () => window(9807) as never, fileInDestination: (drafts, at, held) => fileCiLearningInDestination(drafts, at, held, f.deps) });
  assert.equal(refusing.filedCount, 0);
  assert.match(refusing.refusals![0]!.reason, /the plan refused it/);
  assert.deepEqual(f.released, ["W1-T96001"], "the id of a refused record goes back");
  const failing = await run(h.dir, { fileInDestination: async () => { throw new Error("no id could be reserved"); } });
  assert.equal(failing.filingError, "no id could be reserved");
  put(h.dir, "state/plan-destination.json", "{");
  const unread = await run(h.dir, { fileInDestination: async () => assert.fail("nothing is filed on a guess") });
  assert.match(unread.filingError!, /no lesson can be filed/);

  const oneTask = loadPlanFromYaml("- id: A\n  title: a task\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n", "one-task");
  const rows: Record<string, unknown>[] = [];
  for (const result of [refusing, failing]) {
    await runDaemon(oneTask, {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => () => false,
      runOne: async (id) => ({ taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" }), sleep: async () => {}, sweep: async () => {},
      log: (step, fields) => { if (step === "ci_learning_cadence.ran") rows.push(fields!); },
      checkCiLearningCadence: () => ({ fire: true, reason: "due" }), runCiLearningCadence: async () => result,
    }, { max: 1, pollIntervalMs: 60_000 });
    await drainDetachedSweepActions({ boundMs: 5_000 });
  }
  assert.deepEqual(rows.map((r) => [r.refusals, r.filing_error]), [[refusing.refusals, undefined], [undefined, "no id could be reserved"]]);
});

test("a landing that carries nothing says why for every draft it was given", async (t) => {
  const h = host(t);
  const f = filing(h.dir, async () => ({ landed: [], waiting: [], refused: [], setAside: [], pushed: false, error: "git is unavailable" }));
  const failed = await fileCiLearningInDestination([draftOf(9801, "ci-gate")], h.at, [], f.deps);
  assert.deepEqual([failed.error, failed.refused], ["git is unavailable", [{ findingId: "ci-learning:9801:ci-gate", reason: "git is unavailable" }]]);
  const silent = filing(h.dir, async () => ({ landed: [], waiting: [], refused: [], setAside: [], pushed: false }));
  const lost = await fileCiLearningInDestination([draftOf(9801, "ci-gate")], h.at, [], silent.deps);
  assert.match(lost.refused[0]!.reason, /did not say/);
  const broken = { ...draftOf(9801, "ci-gate"), findingId: "not-a-lesson" };
  const linted = await fileCiLearningInDestination([broken], h.at, [], f.deps);
  assert.equal(linted.refused.length, 1);
  assert.equal(f.minted.length, 1, "a record the plan would refuse spends no id");
  const pub = await withLiveWritesAllowed(() => landCiLearningShardsAsync([draftOf(9801, "ci-gate")], h.plan.clone.dir, {
    stateRoot: h.dir, mintTaskId: () => "W1-T96009", planOrigins: [], renderShard: ciLearningShardYaml, recordVerdict: ciLearningRecordVerdict,
    gh: () => "[]", planPrPreflight: async () => ({ ok: false, failures: [{ check: "lint-plan", firstLine: "the public plan is closed" }], unreadable: [] }),
  }));
  assert.match(pub.error!, /the public plan is closed/, "the public landing says why too");
});

test("a filing's rows reach the ledger under its own run", async (t) => {
  const { dir } = ownedFixtureDir(t, "ci-lesson-rows");
  const deps = ciLearningDestinationDeps(dir, dir, "CI-LEARNING-1");
  await deps.releaseTaskId("W1-T96001", "an id this run never held");
  deps.log("ci_lesson.fixture", { landed: 1 });
  deps.log("ci_lesson.bare");
  const rows = readFileSync(join(dir, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(rows.map((r) => [r.run_id, r.step, r.landed]), [["CI-LEARNING-1", "ci_lesson.fixture", 1], ["CI-LEARNING-1", "ci_lesson.bare", undefined]]);
});

test("a lesson filed in the private plan is judged with the public ones", async (t) => {
  const h = host(t, { "plan/tasks.d/W1-T96001-a.yaml": ciLearningShardYaml(draftOf(9801, "ci-gate"), "W1-T96001") });
  const own = { findingId: "ci-learning:1:lint", gate: "lint", watermarkPr: 1 } as never;
  const both = await withDestinationLessons({ status: "measured", lessons: [own] }, h.at);
  assert.deepEqual(both.status === "measured" && both.lessons.map((l) => l.findingId), ["ci-learning:1:lint", "ci-learning:9801:ci-gate"]);
  const reopened: string[] = [];
  await run(h.dir, { planOrigins: ["ci-learning:9801:ci-gate"], loadWindow: () => window(9805) as never,
    fileInDestination: async (drafts) => (reopened.push(...drafts.map((d) => d.findingId)), { filed: [], skipped: [], refused: [] }) });
  assert.deepEqual(reopened, ["ci-learning:9805#r1:ci-gate"], "its check failed again after it, so the daily run reopens it");
  assert.equal((await withDestinationLessons({ status: "unreadable" }, h.at)).status, "unreadable");
  assert.equal((await withDestinationLessons({ status: "measured", lessons: [] }, { ...h.at, checkoutDir: join(h.dir, "absent") })).status, "unreadable");
});

test("the command files its drafts in the private plan too", async (t) => {
  const h = host(t);
  const lines: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => { lines.push(args.join(" ")); });
  t.mock.method(console, "error", (...args: unknown[]) => { lines.push(args.join(" ")); });
  const checks = { destinationStateDir: () => join(h.dir, "state"), destinationPrFetch: () => [] };
  const command = (async (_rest: string[], deps: { landShards?: (d: unknown[], r: string, o: unknown) => unknown }) => {
    try { deps.landShards!([draftOf(9801, "ci-gate")], h.dir, {}); } catch (e) { lines.push(`threw ${(e as Error).message}`); }
    return 0;
  }) as never;
  const opsOrigins = async () => [];
  const f = filing(h.dir, landing());
  assert.equal(await ciLearningCommandWithDestination([], checks, command, { stateRoot: h.dir, opsOrigins, file: (d, at, held) => fileCiLearningInDestination(d, at, held, f.deps) }), 0);
  assert.ok(lines.some((l) => l.includes("FILED W1-T96001")), lines.join("\n"));
  await ciLearningCommandWithDestination([], checks, command, { stateRoot: h.dir, opsOrigins, file: async () => { throw new Error("no landing"); } });
  assert.ok(lines.some((l) => l.includes("NOT FILED") && l.includes("no landing")));
  put(h.dir, "state/plan-destination.json", "{");
  await ciLearningCommandWithDestination([], checks, command, { stateRoot: h.dir, opsOrigins });
  assert.ok(lines.some((l) => l.startsWith("threw no lesson can be filed")));
  ciLearningCommand(["--force"], { root: h.dir, planOrigins: [], loadWindow: () => window(9801) as never, loadLessons: () => ({ status: "measured", lessons: [] }),
    landShards: () => { throw new Error("the plan is unread"); } });
  assert.ok(lines.some((l) => l.includes("NOT FILED") && l.includes("the plan is unread")), "the command says what it could not file");
});
