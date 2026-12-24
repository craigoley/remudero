import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import { landTaskFilesAsync } from "#src/lib/feedback-landing.js";
import { runGardenAsync, type GardenerDeps } from "#src/lib/gardener.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { productionPlanGardenOps, type PlanOpsRead } from "#src/lib/plan-gardener.js";
import { planPrPreflightAsync, type PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import {
  buildRedesignSources, REDESIGN_AFTER_MS, REDESIGN_OPS_LANDING_RESULT_STEP, REDESIGN_OPS_LANDING_STEP,
  redesignCandidates, redesignGardenSpec, redesignOpsHeld, redesignOpsLandTaskFiles, type RedesignSources,
} from "#src/lib/redesign-gardener.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";

const OPS_ID = "W1-T90001";
const OPS_SHARD = `plan/tasks.d/${OPS_ID}-held-example.yaml`;
const OTHER_SHARD = "plan/tasks.d/other.yaml";
const T0 = Date.parse("2026-12-20T12:00:00Z");
const PREFLIGHT_REFUSED = "the plan preflight refused it: ";

/**
 * A real `rmd lint-plan` run's output (scripts/lint-plan-offline.mjs with --repo-root and --code-root, the ops landing's
 * own argv) on a record whose amendment shares one whole-file proof between two criteria; only the tree path differs.
 */
const LINT_OUTPUT = [
  `✗ ${OPS_ID}: 2 violation(s) (0 pre-existing on base origin/main at merge-base 157a6ecc069a)`,
  "    [shared-proof] criteria 1, 2 share the identical proof \"unit test: test/gardeners/held-example.test.ts\". That asks the reviewer different claims with the same evidence, so the proof may be non-responsive to one of them. Use a distinct per-criterion test-title proof such as `unit test: <exact test title>` for each claim, or keep the shared proof only when one falsifier deliberately answers every named criterion. Because this is a whole-file unit-test proof for test/gardeners/held-example.test.ts, and test/gardeners/held-example.test.ts is also in files:, it is likely to pass at the merge base too; a proof that passes on both trees cannot carry the positive override. — introduced by this plan-only shard; resolve it before filing (W1-T3814)",
  `    [design-invariant-proof] task ${OPS_ID}: design declares neither \`INVARIANT <slug>: <statement>\` nor \`NO-INVARIANTS: <reason>\`; inventory the prior behavior (output buckets, legacy receipts, defaults, error/unknown paths, public side effects) and declare one form`,
  "",
  "rmd lint-plan: 1 task(s) checked (1 new/changed vs origin/main at merge-base 157a6ecc069a) — 1 failing, 0 warning(s)",
  "  read: /tmp/rmd-plan-pr-preflight-Xq1/tree/plan/tasks.yaml (sha256:37517e5f3dc6)",
  "  offline subset: GitHub reads disabled; post-merge-amendment (block) omitted; duplicate-title (warn) omitted; duplicate-surface merge-credit filtering unavailable and may over-report warnings; whole-plan merge-credit scoping falls back to status",
  "",
].join("\n");
const VIOLATIONS = LINT_OUTPUT.split("\n").filter((line) => line.startsWith("    [")).map((line) => line.trim());

const GREEN: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
const answer = (draft: string) => `REDESIGN: ${JSON.stringify({
  verdict: "amend", amendment: `Exercise the runtime entry point (${draft}).`, reason: "The task needs a clearer test boundary.",
})}`;

function record(id: string): string {
  return [
    `- id: ${id}`, "  title: cover the entry point", "  repo: remudero", "  type: implement",
    "  verify: auto", "  risk: low", "  depends_on: []", "  status: queued",
    `  # refusal-amendment (${id}, run run-example, 2026-12-20T08:00:00.000Z): the worker refused criterion 1`,
    `  #   worker evidence: ${id} needs a runtime test.`,
    "  files:", "    - src/example.ts", "  acceptance:", "    - claim: the entry point works",
    '      proof: "grep: entry in src/example.ts"', "",
  ].join("\n");
}

/** The ops landing's plan preflight refusing the record's own bytes, as the real preflight builds the finding. */
async function lintRefusal(cwd: string): Promise<PlanPrPreflightResult> {
  const reading = { status: 0, output: "" };
  const red = await planPrPreflightAsync({ cwd, title: "docs(plan): land the Architect's amendment", body: "" }, {
    lintPlan: async () => ({ status: 1, output: LINT_OUTPUT }),
    taskIdExistence: async () => reading, shardCensus: async () => reading, checkProof: async () => 0,
    destinationStateDir: () => undefined,
  });
  assert.deepEqual(red.failures.map((f) => [f.check, f.firstLine]), [["lint-plan", LINT_OUTPUT.split("\n")[0]]]);
  for (const line of VIOLATIONS) assert.ok(red.failures[0]!.lines?.includes(line), `the finding keeps ${line.slice(0, 40)}`);
  return red;
}

/**
 * One redesign gardener over an ops record, landing through the real sealed landing into a real clone. `preflight` is
 * the record's own verdict (main is always green); GitHub is a stub that opens, lists and reports pull requests.
 */
async function world(t: TestContext, answers: readonly string[]) {
  let now = T0;
  const clock = clockFromMillisFn(() => now);
  const { dir: root } = gitRepo({ scope: t, kind: "redesign-lint-redraft" });
  const stateDir = join(root, "state");
  for (const dir of ["plan/tasks.d", "src", "state"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
  writeFileSync(join(root, "src/example.ts"), "export {};\n");
  const rows: Array<Record<string, unknown>> = [];
  const prompts: string[] = [];
  const deps: GardenerDeps = {
    repoRoot: root, stateDir, clock, seed: 1,
    log: (step, data) => { rows.push({ ...data, step, ts: clock.iso() }); },
    mergedPlanLint: () => undefined,
    openWorkspace: () => ({ root, land: () => assert.fail("the record belongs to the ops catalog"), dispose: () => {} }),
  };
  const overrides: Partial<RedesignSources> = {
    judgeText: async (prompt) => {
      prompts.push(prompt);
      return answers[prompts.length - 1] ?? assert.fail(`unexpected Architect request ${prompts.length}`);
    },
    ledger: (steps, since) => rows.filter((r) => steps.includes(String(r.step)) && String(r.ts) >= since),
  };
  const destination = { owner: "craigoley", repo: "remudero-ops" };
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: "craigoley/remudero-ops", kinds: ["task"] }));
  const { clone } = originWithClone(join(root, "repos", destination.repo), { scope: t, seed: {
    "plan/tasks.yaml": "[]\n", [OPS_SHARD]: record(OPS_ID), [OTHER_SHARD]: record("W1-T90002"), "world.txt": `${root}\n`,
  } });
  const main = clone.git("rev-parse", "HEAD");
  const red = await lintRefusal(clone.dir);
  const gh = { open: [] as Array<{ url: string }>, states: new Map<string, string>(), creates: 0 };
  const ghText = (args: string[]): string => {
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify(gh.open);
    if (args[0] === "pr" && args[1] === "create") {
      const url = `https://github.com/craigoley/remudero-ops/pull/${9100 + ++gh.creates}`;
      gh.open = [{ url }];
      gh.states.set(url, "OPEN");
      return url;
    }
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ state: gh.states.get(args[2]!) ?? "OPEN" });
    return "[]";
  };
  const state = { preflight: GREEN };
  const planPrPreflight = async (sha: string): Promise<PlanPrPreflightResult> => (sha === main ? GREEN : state.preflight);
  const ops = productionPlanGardenOps({
    repoRoot: root, stateDir, stateRoot: root, log: deps.log,
    // run-task.ts's wiring: the redesign records each submitted record's own outcome around the sealed landing.
    landTaskFiles: redesignOpsLandTaskFiles(deps.log, (dir, inputs, opts) => landTaskFilesAsync(dir, inputs, { ...opts, gh: ghText, planPrPreflight })),
  });
  const snapshot: Extract<PlanOpsRead, { outcome: "ok" }> = {
    outcome: "ok", pin: main, tasks: parseTasksFromYaml(record(OPS_ID), OPS_SHARD),
    shards: new Map([[OPS_ID, OPS_SHARD]]), sources: new Map([[OPS_SHARD, record(OPS_ID)]]),
  };
  const pass = () => withLiveWritesAllowed(async () => {
    await runGardenAsync(redesignGardenSpec(deps, overrides, { read: async () => snapshot, land: ops.land }), deps);
    await ops.settled();
  });
  const asked = () => redesignCandidates(buildRedesignSources(deps, overrides, snapshot)).some((c) => c.id === OPS_ID);
  const results = () => rows.filter((r) => r.step === REDESIGN_OPS_LANDING_RESULT_STEP)
    .flatMap((r) => r.records as Array<Record<string, unknown>>).filter((r) => r.path === OPS_SHARD);
  const submissions = () => rows.filter((r) => r.step === REDESIGN_OPS_LANDING_STEP)
    .flatMap((r) => r.records as Array<Record<string, unknown>>);
  const keys = () => submissions().flatMap((r) => [...r.signatures as string[], ...r.evidence_keys as string[]]);
  return {
    rows, prompts, red, gh, state, ops, pass, asked, results, submissions, keys,
    advance: (ms: number) => { now += ms; },
    held: () => redesignOpsHeld(rows.filter((r) => r.step === REDESIGN_OPS_LANDING_STEP || r.step === REDESIGN_OPS_LANDING_RESULT_STEP), now),
    landOther: () => withLiveWritesAllowed(async () => {
      ops.land([{ relPath: OTHER_SHARD, content: `${record("W1-T90002")}  # tended\n`, claim: "the other record is tended",
        proof: `grep: tended in ${OTHER_SHARD}` }], main);
      await ops.settled();
    }),
  };
}

test("W1-T17534 a landing refused by the plan lint names each violation in its result", async (t) => {
  const w = await world(t, [answer("first draft")]);
  w.state.preflight = w.red;
  await w.pass();
  assert.equal(w.prompts.length, 1, "the Architect was asked once");
  const [result] = w.results();
  assert.ok(result, `the landing answered the submitted record: ${JSON.stringify(w.rows.map((r) => r.step))}`);
  assert.equal(result.outcome, "held");
  const reason = String(result.reason);
  assert.ok(reason.startsWith(`${PREFLIGHT_REFUSED}[lint-plan] ✗ ${OPS_ID}: 2 violation(s) (0 pre-existing on base origin/main`), reason);
  for (const line of w.red.failures[0]!.lines!) {
    assert.ok(reason.includes(line), `the held reason names the finding's line ${JSON.stringify(line.slice(0, 60))}: ${reason}`);
  }
  for (const line of VIOLATIONS) assert.ok(reason.includes(line), `the held reason names the violation ${line.slice(0, 40)}`);
  assert.equal(reason.split(LINT_OUTPUT.split("\n")[0]!).length, 2, "the first line is named once, not repeated by its detail");
});

test("W1-T17534 a lint-refused redesign is redrafted once with its violations", async (t) => {
  const w = await world(t, [answer("first draft"), answer("second draft"), answer("repaired draft")]);
  w.state.preflight = w.red;
  await w.pass();
  assert.deepEqual(w.results().map((r) => r.outcome), ["held"]);
  assert.equal(w.asked(), false, "the pass that recorded the refusal is not followed at once by a redraft");

  w.advance(REDESIGN_AFTER_MS);
  assert.equal(w.asked(), true, "a later pass releases the lint-refused record for a redraft");
  await w.pass();
  assert.equal(w.prompts.length, 3, "the redraft is asked, then repaired once with the landing's violations");
  const repair = w.prompts[2]!;
  assert.match(repair, /Your amendment draft was refused/);
  assert.ok(repair.includes(answer("second draft")), "the repair input carries the draft it repairs");
  assert.ok(repair.includes(`PLAN LINT REFUSAL\n`), "the violations ride in the self-lint repair's own section");
  for (const line of VIOLATIONS) assert.ok(repair.includes(line), `the repair input names ${line.slice(0, 40)}`);
  const [, redraft] = w.submissions();
  assert.ok(redraft, "the repaired draft was submitted to the landing");
  assert.equal(redraft.lint_redraft, true, "the submission records that it is the record's redraft");
  assert.deepEqual(w.submissions().map((s) => s.lint_redraft), [undefined, true], "the first draft is not a redraft");
  assert.deepEqual(w.results().map((r) => r.outcome), ["held", "held"], "the landing refused the redraft again");

  for (const later of [REDESIGN_AFTER_MS, 24 * REDESIGN_AFTER_MS]) {
    w.advance(later);
    assert.equal(w.asked(), false, "a redraft the preflight refused again stays held");
    assert.deepEqual([...new Set(w.held())].sort(), [...new Set(w.keys())].sort());
  }
  await w.pass();
  assert.equal(w.prompts.length, 3, "no further draft is asked for");
});

test("W1-T17534 a carried or declined redesign record stays held", async (t) => {
  const w = await world(t, [answer("carried draft")]);
  await w.pass();
  const [carried] = w.results();
  assert.deepEqual([carried?.outcome, carried?.reason], ["held", "carried by https://github.com/craigoley/remudero-ops/pull/9101"]);
  for (const later of [REDESIGN_AFTER_MS, 24 * REDESIGN_AFTER_MS]) {
    w.advance(later);
    assert.equal(w.asked(), false, "a record its landing pull request carries is not redrafted");
    assert.deepEqual([...new Set(w.held())].sort(), [...new Set(w.keys())].sort());
  }

  // The operator closes the landing pull request; the next landing sets the declined record aside.
  w.gh.states.set("https://github.com/craigoley/remudero-ops/pull/9101", "CLOSED");
  w.gh.open = [];
  await w.landOther();
  const aside = w.rows.find((r) => r.step === "task_files_landing.set_aside" && r.path === OPS_SHARD);
  assert.match(String(aside?.reason), /^its landing pull request https:\/\/github\.com\/craigoley\/remudero-ops\/pull\/9101 was closed without a merge$/,
    JSON.stringify(w.rows.map((r) => r.step)));
  for (const later of [REDESIGN_AFTER_MS, 24 * REDESIGN_AFTER_MS]) {
    w.advance(later);
    assert.equal(w.asked(), false, "a record a closed pull request declined is not redrafted");
    assert.deepEqual([...new Set(w.held())].sort(), [...new Set(w.keys())].sort());
  }
  await w.pass();
  assert.equal(w.prompts.length, 1, "neither hold asks the Architect again");
});
