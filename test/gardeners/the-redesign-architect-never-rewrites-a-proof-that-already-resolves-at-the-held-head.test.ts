import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import { runGardenAsync, type GardenerDeps } from "#src/lib/gardener.js";
import type { PlanOpsRead } from "#src/lib/plan-gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import {
  buildRedesignSources, REDESIGN_JUDGED_STEP, redesignCandidates, redesignEditRefusal, redesignGardenSpec,
  type RedesignEdit, type RedesignSources,
} from "#src/lib/redesign-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const ID = "W1-T16101";
const SHARD = `plan/tasks.d/${ID}-held-example.yaml`;
const SOURCE = "src/lib/held-example.ts";
const SUITE = "test/gardeners/held-example.test.ts";
const TITLE = "held entry accepts input [v1]";
const clock = fixedClock(Date.parse("2026-12-04T12:00:00Z"));
const replacement = "unit test: replacement entry accepts input";

function fixture(t: TestContext, proofs: string[], edit: RedesignEdit, held = true) {
  const repo = gitRepo({ scope: t, kind: "redesign-held-proof" });
  const root = repo.dir;
  for (const dir of ["plan", "src/lib", "test/gardeners", "state"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
  writeFileSync(join(root, SOURCE), "export {};\n");
  writeFileSync(join(root, "test/gardeners/control.test.ts"), 'import { test } from "node:test";\ntest("control title", () => {});\n');
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "chore: seed main");
  const base = repo.git("rev-parse", "HEAD");
  writeFileSync(join(root, SOURCE), "export const held = true;\n");
  writeFileSync(join(root, SUITE), [
    'import { test } from "node:test";',
    `test(${JSON.stringify(TITLE)}, () => {});`,
    '// test("comment-only held title", () => {});', "",
  ].join("\n"));
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "test: add held proofs");
  const head = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "--quiet", base);
  const text = [
    `- id: ${ID}`, "  title: cover the held entry", "  repo: remudero", "  type: implement",
    "  verify: human", "  risk: low", "  depends_on: []",
    `  # refusal-amendment (${ID}, run fixture-1, 2026-12-04T10:00:00Z): criterion needs design`,
    "  status: queued", "  files:", `    - ${SOURCE}`, "  acceptance:",
    ...proofs.flatMap((proof, i) => [`    - claim: entry behavior ${i + 1}`, `      proof: ${JSON.stringify(proof)}`]), "",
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
      prompts.push(prompt);
      return `REDESIGN: ${JSON.stringify({ verdict: "amend", reason: edit.reason, amendment: edit.amendment,
        files_add: edit.filesAdd, proofs: edit.proofs })}`;
    },
  };
  const sources = buildRedesignSources(deps, overrides, ops);
  const run = (extra: Partial<RedesignSources> = {}) => runGardenAsync(redesignGardenSpec(deps, { ...overrides, ...extra }, {
    read: async () => ops, land: (inputs) => { proposed.push(...inputs); },
  }), deps);
  return { repo, root, head, base, text, task: tasks[0]!, sources, run, proposed, prompts, rows };
}

const amend = (criterion = 1): RedesignEdit => ({
  filesAdd: [], proofs: [{ criterion, proof: replacement }],
  amendment: "Exercise the entry behavior directly.", reason: "The missing proof needs a reachable target.",
});

test("W1-T16101 criterion 1: the redesign Architect never rewrites a proof that already resolves at the held head", async (t) => {
  for (const proof of [`unit test: ${TITLE}`, `unit test: ${SUITE}`, `grep: ^export const held = true;$ in ${SOURCE}`]) {
    await t.test(proof, async (t) => {
      const w = fixture(t, [proof, "unit test: missing entry rejects input"], amend());
      const [candidate] = redesignCandidates(w.sources);
      assert.deepEqual(candidate?.heldHeads, [w.head], "the full held SHA reaches the candidate from sweep rows");
      const resolves = w.sources.proofResolvesAt!;
      const atBase = await resolves(proof, w.base);
      const atHead = await resolves(proof, w.head);
      assert.equal(atBase, false, "main has no matching proof");
      assert.equal(atHead, true, "the held commit carries the proof even though the checkout does not");
      assert.equal(redesignEditRefusal(w.task, amend(), w.sources.pathKind, w.sources.readTarget), undefined,
        "the original guard accepts this rewrite");
      assert.equal(redesignEditRefusal(w.task, amend(), w.sources.pathKind, w.sources.readTarget,
        { heads: [w.base, w.head], resolves: (_, head) => head === w.base ? atBase : atHead }),
      `criterion 1's proof already resolves at ${w.head}; it is not what held the PR`);
      await w.run();
      // W1-T17354: the rest of the draft lands, and the resolving proof stays as the record had it.
      assert.equal(w.proposed.length, 1, JSON.stringify(w.rows));
      assert.deepEqual(parseTasksFromYaml(w.proposed[0]!.content, SHARD)[0]?.acceptance?.map((c) => c.proof),
        [proof, "unit test: missing entry rejects input"], "the proof that resolves is never rewritten");
      assert.equal(w.sources.readShard(SHARD, ID), w.text);
      assert.equal(w.prompts.length, 1, "a draft that lands without the rewrite spends no repair");
      const judged = w.rows.filter((r) => r.step === REDESIGN_JUDGED_STEP);
      assert.deepEqual(judged, [], "no draft is recorded as refused");
    });
  }
});

test("a proof missing at the held head may still be rewritten", async (t) => {
  for (const proof of ["unit test: missing entry rejects input", "unit test: test/gardeners/absent-entry.test.ts",
    "grep: required entry in src/lib/absent-entry.ts", `grep: required entry in ${SOURCE}`]) {
    await t.test(proof, async (t) => {
      const w = fixture(t, [`unit test: ${TITLE}`, proof], amend(2));
      assert.equal(await w.sources.proofResolvesAt!(proof, w.head), false);
      await w.run();
      assert.equal(w.prompts.length, 1);
      assert.equal(w.proposed.length, 1, JSON.stringify(w.rows));
      const [after] = parseTasksFromYaml(w.proposed[0]!.content, SHARD);
      assert.deepEqual(after?.acceptance, [
        { claim: "entry behavior 1", proof: `unit test: ${TITLE}` },
        { claim: "entry behavior 2", proof: replacement },
      ]);
    });
  }
});

test("W1-T16101 criterion 3: unheld-redesign-unchanged preserves the original edit judgment", async (t) => {
  const w = fixture(t, [`unit test: ${TITLE}`], amend(), false);
  assert.equal(redesignCandidates(w.sources)[0]?.heldHeads, undefined);
  const sources = { ...w.sources, proofResolvesAt: () => assert.fail("an unheld task has no head to query") };
  assert.equal(redesignEditRefusal(w.task, amend(), sources.pathKind, sources.readTarget,
    { heads: [], resolves: sources.proofResolvesAt }), undefined);
  await w.run({ proofResolvesAt: sources.proofResolvesAt });
  assert.equal(w.proposed.length, 1, JSON.stringify(w.rows));
  assert.equal(parseTasksFromYaml(w.proposed[0]!.content, SHARD)[0]?.acceptance?.[0]?.proof, replacement);
});

test("held file-only amendments and unchanged proofs retain their original judgment", async (t) => {
  for (const edit of [
    { ...amend(), filesAdd: [SUITE], proofs: [] },
    { ...amend(), proofs: [{ criterion: 1, proof: `unit test: ${TITLE}` }] },
  ]) {
    const w = fixture(t, [`unit test: ${TITLE}`], edit);
    await w.run();
    assert.equal(w.prompts.length, 1, w.prompts[1]);
    assert.equal(w.proposed.length, 1);
    assert.equal(parseTasksFromYaml(w.proposed[0]!.content, SHARD)[0]?.acceptance?.[0]?.proof, `unit test: ${TITLE}`);
  }
});

test("the held-head resolver follows moved test paths and excludes comment-only titles", async (t) => {
  const w = fixture(t, [`unit test: ${TITLE}`], amend());
  assert.equal(await w.sources.proofResolvesAt!("unit test: test/old-folder/held-example.test.ts", w.head), true);
  assert.equal(await w.sources.proofResolvesAt!("unit test: comment-only held title", w.head), false);
  assert.equal(await w.sources.proofResolvesAt!("demonstration: inspect the entry", w.head), false);
  assert.equal(await w.sources.proofResolvesAt!("file state: absent in src/lib/absent-entry.ts", w.head), false);
  assert.equal(await w.sources.proofResolvesAt!(`unit test: ${TITLE}`, "missing-ref"), undefined);
  assert.equal(await w.sources.proofResolvesAt!(`grep: held in ${SOURCE}`, "missing-ref"), undefined);
});

test("a task held at several heads preserves a proof resolving at any qualifying head", async (t) => {
  const w = fixture(t, [`unit test: ${TITLE}`], amend());
  w.rows.unshift(...["2026-12-04T10:30:00Z", "2026-12-04T11:50:00Z"].map((ts) => ({
    step: "sweep.disposed", ts, task_id: ID, pr_number: 102, head_sha: w.base,
    disposition: "refused-escalate", reason: "fix needs design at this exact head",
  })));
  assert.deepEqual(redesignCandidates(w.sources)[0]?.heldHeads, [w.base, w.head]);
  await w.run();
  // W1-T17354: the draft's words land; the proof that resolves at the second of the two heads does not change.
  assert.equal(w.proposed.length, 1, JSON.stringify(w.rows));
  assert.deepEqual(parseTasksFromYaml(w.proposed[0]!.content, SHARD)[0]?.acceptance?.map((c) => c.proof), [`unit test: ${TITLE}`]);
});
