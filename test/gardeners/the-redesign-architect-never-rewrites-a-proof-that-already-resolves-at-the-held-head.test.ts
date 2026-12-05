import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { runGardenAsync, type GardenerDeps } from "#src/lib/gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import {
  buildRedesignSources, REDESIGN_JUDGED_STEP, redesignCandidates, redesignEditRefusal, redesignGardenSpec,
  type RedesignEdit, type RedesignSources,
} from "#src/lib/redesign-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const ID = "W1-T101";
const REL = `plan/tasks.d/${ID}-held.yaml`;
const clock = fixedClock(Date.parse("2026-12-05T12:00:00Z"));
const replacement = "unit test: replacement proof";
const titleProof = "unit test: existing proof [literal]";
const fileProof = "unit test: test/worker/present.test.ts";
const grepProof = "grep: ^ready[[:space:]]*$ in src/evidence.txt";

function fixture(t: TestContext, proof = titleProof, held = true, presentPath = "test/worker/present.test.ts") {
  const repo = gitRepo({ scope: t });
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, rel)), { recursive: true });
    writeFileSync(join(repo.dir, rel), text);
  };
  const text = [
    `- id: ${ID}`, "  title: held task", "  repo: remudero", "  type: implement", "  verify: human",
    "  risk: low", "  priority: 1", "  depends_on: []",
    "  # refusal-amendment (W1-T101, run fixture, 2026-12-05T09:00:00.000Z): criterion 2 needs a new proof",
    "  #   this task is held from dispatch until its record changes; an Architect must make the change above",
    "  status: queued", "  attempts: 0", "  files:", "    - src/evidence.txt", "  acceptance:",
    '    - claim: "the first behavior holds"', `      proof: ${JSON.stringify(proof)}`,
    '    - claim: "the second behavior holds"', '      proof: "unit test: absent proof"', "",
  ].join("\n");
  write(REL, text);
  write("test/worker/control.test.ts", 'import { test } from "node:test";\ntest("control proof", () => {});\n');
  repo.git("add", ".");
  repo.git("commit", "-qm", "chore: main fixture");
  const main = repo.git("rev-parse", "HEAD");
  write(presentPath, 'import { test } from "node:test";\ntest("existing proof [literal]", () => {});\n');
  write("src/evidence.txt", "ready\n");
  write("src/EVIDENCE", "ready\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "test: held proof fixture");
  const head = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "--quiet", "--detach", main);
  const rows: Array<Record<string, unknown>> = held ? [3 * 60, 5].map((minutes) => ({
    step: "sweep.disposed", task_id: ID, pr_number: 42, head_sha: head,
    ts: new Date(clock.now() - minutes * 60_000).toISOString(), disposition: "refused-escalate",
    reason: "fix needs design at this exact head — criterion 2's proof is absent",
  })) : [];
  let edit: RedesignEdit = { filesAdd: [], proofs: [{ criterion: 1, proof: replacement }],
    amendment: "Exercise the same behavior through its runtime surface.", reason: "repair the missing proof" };
  const landed: unknown[] = [];
  const deps: GardenerDeps = {
    repoRoot: repo.dir, stateDir: join(repo.dir, "state"), clock, seed: 1,
    log: (step, data = {}) => { rows.push({ ...data, step, ts: clock.iso() }); },
    mergedPlanLint: () => undefined,
    openWorkspace: () => ({ root: repo.dir, dispose: () => {}, land: (input) => {
      landed.push(input); return "https://example.test/pull/1";
    } }),
  };
  mkdirSync(deps.stateDir, { recursive: true });
  const overrides: Partial<RedesignSources> = {
    plan: () => {
      const tasks = parseTasksFromYaml(readFileSync(join(repo.dir, REL), "utf8"), REL);
      return { open: tasks, all: tasks, shards: new Map([[ID, REL]]) };
    },
    ledger: (steps, since) => rows.filter((row) => steps.includes(String(row.step)) && String(row.ts) >= since),
    settled: () => new Set(), landingRefusal: () => undefined,
    judgeText: async () => `REDESIGN: ${JSON.stringify({ verdict: "amend", files_add: edit.filesAdd,
      proofs: edit.proofs, amendment: edit.amendment, reason: edit.reason })}`,
  };
  const run = () => runGardenAsync(redesignGardenSpec(deps, overrides), deps);
  return { repo, head, main, rows, text, deps, overrides, landed, run,
    edit: (next: RedesignEdit) => { edit = next; },
    read: () => parseTasksFromYaml(readFileSync(join(repo.dir, REL), "utf8"), REL)[0]!,
  };
}

test("a proof that resolves at the held head is not rewritten", async (t) => {
  const cases: Array<[string, string]> = [
    ...[titleProof, fileProof, grepProof, "unit test: test/old/present.test.ts",
      "grep: ^ready[[:space:]]*$ in src/EVIDENCE"].map((proof): [string, string] =>
      [proof, "test/worker/present.test.ts"]),
    [titleProof, "test/present.test.ts"],
    ["unit test: test/present.test.ts", "test/present.test.ts"],
    [titleProof, "test/worker/nested/present.test.ts"],
  ];
  for (const [proof, presentPath] of cases) {
    await t.test(`${proof} at ${presentPath}`, async (st) => {
      const w = fixture(st, proof, true, presentPath);
      w.edit({ filesAdd: ["test/worker/new.test.ts"], proofs: [
        { criterion: 2, proof: replacement }, { criterion: 1, proof: replacement },
      ], amendment: "Keep both behaviors.", reason: "repair criterion 2" });
      await w.run();
      assert.deepEqual(w.landed, [], "a refused edit never opens a landing");
      assert.equal(readFileSync(join(w.repo.dir, REL), "utf8"), w.text);
      const refusal = w.rows.find((row) => row.step === REDESIGN_JUDGED_STEP);
      assert.equal(refusal?.outcome, "refused");
      assert.ok(String(refusal?.reason).includes(`criterion 1's proof already resolves at ${w.head}`));
    });
  }
});

test("a proof missing at the held head may still be rewritten", async (t) => {
  for (const proof of ["unit test: absent proof", "unit test: test/worker/absent.test.ts",
    "grep: absent in src/evidence.txt", "grep: ready in src/absent.txt"]) {
    await t.test(proof, async (st) => {
      const w = fixture(st, proof);
      // The working tree has a hit for every missing proof; only the committed held head can answer correctly.
      mkdirSync(join(w.repo.dir, "src"), { recursive: true });
      writeFileSync(join(w.repo.dir, "src/evidence.txt"), "absent\n");
      writeFileSync(join(w.repo.dir, "src/absent.txt"), "ready\n");
      writeFileSync(join(w.repo.dir, "test/worker/absent.test.ts"), 'test("absent proof", () => {});\n');
      w.edit({ filesAdd: ["test/worker/new.test.ts"], proofs: [{ criterion: 1, proof: replacement }],
        amendment: "Keep the first behavior.", reason: "repair the missing target" });
      await w.run();
      assert.equal(w.landed.length, 1);
      assert.equal(w.read().acceptance![0]!.proof, replacement);
      assert.equal(w.read().acceptance![1]!.proof, "unit test: absent proof");
      assert.ok(w.read().files!.includes("test/worker/new.test.ts"));
    });
  }
  const w = fixture(t);
  w.edit({ filesAdd: ["test/worker/new.test.ts"], proofs: [
    { criterion: 1, proof: titleProof }, { criterion: 2, proof: replacement },
  ], amendment: "Keep the resolving proof.", reason: "repair criterion 2" });
  await w.run();
  assert.equal(w.landed.length, 1, "restating an unchanged resolving proof does not rewrite it");
  assert.equal(w.read().acceptance![0]!.proof, titleProof);
  assert.equal(w.read().acceptance![1]!.proof, replacement);
});

test("W1-T16101 criterion 3: an unheld redesign keeps the existing edit verdict", async (t) => {
  const w = fixture(t, "unit test: control proof", false);
  w.overrides.proofResolvesAt = () => assert.fail("an unheld task has no head to resolve");
  const sources = buildRedesignSources(w.deps, w.overrides);
  const task = w.read();
  const edit: RedesignEdit = { filesAdd: [], proofs: [{ criterion: 1, proof: replacement }],
    amendment: "Preserve the claim.", reason: "amend the proof" };
  assert.equal(redesignEditRefusal(task, edit, sources.pathKind, sources.readTarget), undefined);
  assert.match(redesignEditRefusal(task, { ...edit, filesAdd: ["deploy/entrypoint.sh"] }, sources.pathKind)!, /operator-only/);
  await w.run();
  assert.equal(w.landed.length, 1);
  assert.equal(w.read().acceptance![0]!.proof, replacement);
});

test("held-head read failures refuse the edit through the existing refusal path", async (t) => {
  const w = fixture(t);
  for (const row of w.rows) row.head_sha = "missing-commit";
  await w.run();
  assert.deepEqual(w.landed, []);
  const refusal = w.rows.find((row) => row.step === REDESIGN_JUDGED_STEP);
  assert.equal(refusal?.outcome, "refused");
  assert.match(String(refusal?.reason), /criterion 1.*missing-commit/);
});

test("every qualifying held PR supplies its full head to the guard", (t) => {
  const w = fixture(t);
  w.rows.push(...w.rows.slice(0, 2).map((row) => ({ ...row, pr_number: 43, head_sha: w.main })));
  const [candidate] = redesignCandidates(buildRedesignSources(w.deps, w.overrides));
  assert.deepEqual(candidate?.heldHeads, [w.head, w.main]);
});

test("a files-only amendment leaves resolving proofs alone", async (t) => {
  const w = fixture(t);
  w.overrides.proofResolvesAt = () => assert.fail("adding files rewrites no proof");
  w.edit({ filesAdd: ["test/worker/new.test.ts"], proofs: [],
    amendment: "Exercise both claims in the additional suite.", reason: "the runtime suite needs a grant" });
  await w.run();
  assert.equal(w.landed.length, 1);
  assert.equal(w.read().acceptance![0]!.proof, titleProof);
});

test("a resolving proof at a second held PR also refuses the edit", async (t) => {
  const w = fixture(t);
  w.rows.push(...w.rows.map((row) => ({ ...row, pr_number: 43 })));
  for (const row of w.rows) if (row.pr_number === 42) row.head_sha = w.main;
  await w.run();
  assert.deepEqual(w.landed, []);
  assert.ok(w.rows.some((row) => row.step === REDESIGN_JUDGED_STEP &&
    String(row.reason).includes(`criterion 1's proof already resolves at ${w.head}`)));
});

test("the edit guard names an unreadable held proof rather than treating it as absent", (t) => {
  const w = fixture(t);
  const edit: RedesignEdit = { filesAdd: [], proofs: [{ criterion: 1, proof: replacement }],
    amendment: "Preserve the claim.", reason: "repair the proof" };
  const refused = redesignEditRefusal(w.read(), edit, () => "file", undefined, {
    heads: [w.head], proofResolvesAt: () => { throw new Error("object read failed"); },
  });
  assert.ok(refused?.includes(`criterion 1's proof could not be resolved at ${w.head}`));
  assert.ok(refused?.includes("object read failed"));
});
