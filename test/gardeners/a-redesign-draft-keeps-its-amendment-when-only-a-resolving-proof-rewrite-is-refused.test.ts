import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import { runGardenAsync, type GardenerDeps } from "#src/lib/gardener.js";
import type { PlanOpsRead } from "#src/lib/plan-gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { buildRedesignSources, REDESIGN_JUDGED_STEP, redesignGardenSpec, type RedesignEdit } from "#src/lib/redesign-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const ID = "W1-T17354";
const SHARD = `plan/tasks.d/${ID}-held-example.yaml`;
const SOURCE = "src/lib/held-example.ts";
const SUITE = "test/gardeners/held-example.test.ts";
const TITLE = "held entry accepts input [v1]";
const MISSING = "unit test: missing entry rejects input";
const replacement = "unit test: replacement entry accepts input";
const clock = fixedClock(Date.parse("2026-12-04T12:00:00Z"));
const WORDS = "Exercise the entry behavior directly.";

/** A task held at one head whose criterion 1 proof resolves there; `worded` records the draft's words already. */
function fixture(t: TestContext, edit: RedesignEdit, opts: { held?: boolean; worded?: boolean; repair?: RedesignEdit } = {}) {
  const { held = true, worded = false } = opts;
  const repo = gitRepo({ scope: t, kind: "redesign-keeps-amendment" });
  const root = repo.dir;
  for (const dir of ["plan", "src/lib", "test/gardeners", "state"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
  writeFileSync(join(root, SOURCE), "export {};\n");
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "chore: seed main");
  const base = repo.git("rev-parse", "HEAD");
  writeFileSync(join(root, SUITE), ['import { test } from "node:test";', `test(${JSON.stringify(TITLE)}, () => {});`, ""].join("\n"));
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "test: add held proofs");
  const head = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "--quiet", base);
  const text = [
    `- id: ${ID}`, "  title: cover the held entry", "  repo: remudero", "  type: implement",
    "  verify: human", "  risk: low", "  depends_on: []",
    `  # refusal-amendment (${ID}, run fixture-1, 2026-12-04T10:00:00Z): criterion needs design`,
    "  status: queued", "  files:", `    - ${SOURCE}`, "  acceptance:",
    "    - claim: entry behavior 1", `      proof: ${JSON.stringify(`unit test: ${TITLE}`)}`,
    "    - claim: entry behavior 2", `      proof: ${JSON.stringify(MISSING)}`,
    ...(worded ? ["  amendment: |", `    ${WORDS}`] : []), "",
  ].join("\n");
  const tasks = parseTasksFromYaml(text, SHARD);
  const ops: PlanOpsRead = { outcome: "ok", pin: base, shards: new Map([[ID, SHARD]]), sources: new Map([[SHARD, text]]), tasks };
  const rows: Record<string, unknown>[] = held ? ["2026-12-04T10:30:00Z", "2026-12-04T11:50:00Z"].map((ts) => ({
    step: "sweep.disposed", ts, task_id: ID, pr_number: 101, head_sha: head,
    disposition: "refused-escalate", reason: "fix needs design at this exact head: criterion 2 is missing",
  })) : [];
  const proposed: TaskFileInput[] = [];
  const prompts: string[] = [];
  const deps: GardenerDeps = {
    repoRoot: root, stateDir: join(root, "state"), clock, seed: 1,
    log: (step, fields) => rows.push({ ...fields, step, ts: clock.iso() }),
    mergedPlanLint: () => undefined,
    openWorkspace: () => ({ root, land: () => assert.fail("ops records must use the ops landing"), dispose: () => {} }),
  };
  const overrides = {
    ledger: (steps: readonly string[], since: string) => rows.filter((r) => steps.includes(String(r.step)) && String(r.ts) >= since),
    judgeText: async (prompt: string) => {
      const answer = prompts.push(prompt) > 1 ? opts.repair ?? edit : edit;
      return `REDESIGN: ${JSON.stringify({ verdict: "amend", reason: answer.reason, amendment: answer.amendment,
        files_add: answer.filesAdd, proofs: answer.proofs })}`;
    },
  };
  const sources = buildRedesignSources(deps, overrides, ops);
  const run = () => runGardenAsync(redesignGardenSpec(deps, overrides, {
    read: async () => ops, land: (inputs) => { proposed.push(...inputs); },
  }), deps);
  return { head, text, sources, run, proposed, prompts, rows };
}

const draft = (proofs: RedesignEdit["proofs"], filesAdd: string[] = []): RedesignEdit =>
  ({ filesAdd, proofs, amendment: WORDS, reason: "The missing proof needs a reachable target." });
const proofsOf = (content: string) => parseTasksFromYaml(content, SHARD)[0]?.acceptance?.map((c) => c.proof);
const judged = (rows: Record<string, unknown>[]) => rows.filter((r) => r.step === REDESIGN_JUDGED_STEP);

test("W1-T17354 criterion 1: a draft refused only for a resolving proof rewrite lands the rest of its amendment", async (t) => {
  const w = fixture(t, draft([{ criterion: 1, proof: replacement }, { criterion: 2, proof: "unit test: second entry rejects input" }], [SUITE]));
  await w.run();
  assert.equal(w.prompts.length, 1, "no repair is spent: the trimmed draft lands first time");
  assert.equal(w.proposed.length, 1, JSON.stringify(w.rows));
  const content = w.proposed[0]!.content;
  assert.deepEqual(proofsOf(content), [`unit test: ${TITLE}`, "unit test: second entry rejects input"]);
  assert.ok(content.includes(WORDS), "the amendment text lands");
  assert.ok(content.includes(`- ${SUITE}`), "files_add lands");

  const only = fixture(t, draft([{ criterion: 1, proof: replacement }], [SUITE]));
  await only.run();
  assert.equal(only.prompts.length, 1);
  assert.deepEqual(proofsOf(only.proposed[0]!.content), [`unit test: ${TITLE}`, MISSING]);
  assert.ok(only.proposed[0]!.content.includes(`- ${SUITE}`));

  // The one repair is a draft too: it keeps the rest of its amendment in the same way.
  const repaired = fixture(t, { ...draft([]), filesAdd: ["../escape"] }, { repair: draft([{ criterion: 1, proof: replacement }], [SUITE]) });
  await repaired.run();
  assert.equal(repaired.prompts.length, 2);
  assert.deepEqual(proofsOf(repaired.proposed[0]?.content ?? ""), [`unit test: ${TITLE}`, MISSING], JSON.stringify(judged(repaired.rows)));
  assert.ok(repaired.proposed[0]!.content.includes(`- ${SUITE}`));
});

test("W1-T17354 criterion 2: the repair prompt names the resolving criteria and says to leave their proofs unchanged", async (t) => {
  const w = fixture(t, draft([{ criterion: 1, proof: replacement }]), { worded: true });
  await w.run();
  assert.equal(w.prompts.length, 2, "the repair runs once");
  const repair = w.prompts[1]!;
  assert.ok(repair.includes(`Criterion 1's current proof already resolves at the held head ${w.head}: leave it unchanged`), repair);
  assert.ok(!repair.includes("Criterion 2's current proof"), "a criterion whose proof is missing is not named");
  assert.ok(!repair.includes("Use distinct per-criterion test titles"), "the title instruction is dropped for this refusal");

  // A second refusal behind the first is named in the same repair, so the one repair can answer both.
  const both = fixture(t, draft([{ criterion: 1, proof: replacement }, { criterion: 2, proof: "no dialect prefix" }]));
  await both.run();
  assert.match(both.prompts[1]!, /PLAN LINT REFUSAL\ncriterion 1's proof already resolves at [0-9a-f]{40}; it is not what held the PR\ncriterion 2's proof has no dialect prefix/);

  const unrelated = fixture(t, { ...draft([]), filesAdd: ["../escape"] }, { worded: true });
  await unrelated.run();
  assert.ok(unrelated.prompts[1]!.includes("Use distinct per-criterion test titles"), "any other refusal keeps the title instruction");
  assert.ok(!unrelated.prompts[1]!.includes("already resolves at the held head"));
});

test("W1-T17354 criterion 3: a draft that changes nothing once the rewrites are dropped is still refused with the held-head reason", async (t) => {
  const w = fixture(t, draft([{ criterion: 1, proof: replacement }]), { worded: true });
  await w.run();
  assert.deepEqual(w.proposed, []);
  assert.equal(w.sources.readShard(SHARD, ID), w.text);
  const [row] = judged(w.rows);
  assert.equal(row?.outcome, "refused");
  assert.ok(String(row?.reason).includes(`criterion 1's proof already resolves at ${w.head}; it is not what held the PR`), String(row?.reason));
});

test("W1-T17354 criterion 4: invariant a-resolving-proof-is-never-rewritten", async (t) => {
  // Held: whatever lands keeps criterion 1's resolving proof, however the draft is shaped.
  for (const [edit, worded] of [
    [draft([{ criterion: 1, proof: replacement }]), true],
    [draft([{ criterion: 1, proof: replacement }]), false],
    [draft([{ criterion: 1, proof: replacement }, { criterion: 2, proof: "unit test: second entry rejects input" }], [SUITE]), false],
  ] as const) {
    const w = fixture(t, edit, { worded });
    await w.run();
    for (const landed of w.proposed) assert.equal(proofsOf(landed.content)?.[0], `unit test: ${TITLE}`);
  }
  // No held head: the draft is judged as before, so the rewrite lands and the held-head path never runs.
  const free = fixture(t, draft([{ criterion: 1, proof: replacement }]), { held: false });
  await free.run();
  assert.equal(free.prompts.length, 1);
  assert.deepEqual(proofsOf(free.proposed[0]!.content), [replacement, MISSING]);
});
