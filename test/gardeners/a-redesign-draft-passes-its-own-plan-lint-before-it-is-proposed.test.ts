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
  applyRedesignEdit, buildRedesignSources, parseRedesignAnswer, REDESIGN_JUDGED_STEP,
  redesignCandidates, redesignGardenSpec,
} from "#src/lib/redesign-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const ID = "W1-T14974";
const SHARD = `plan/tasks.d/${ID}-held-example.yaml`;
const SOURCE = "src/lib/held-example.ts";
const SUITE = "test/gardeners/held-example.test.ts";
const MISSING = "src/lib/inbox-openapi.ts";
const PIN = "a".repeat(40);
const CLAIMS = ["the entry point accepts a valid record", "the entry point declines an invalid record"];
const TITLES = ["accepts a valid record", "declines an invalid record"];
const TITLE_PROOFS = TITLES.map((title) => `unit test: ${title}`);
const clock = fixedClock(Date.parse("2026-12-04T12:00:00Z"));

const RECORD = [
  `- id: ${ID}`, "  title: cover the held entry point", "  repo: remudero", "  type: implement",
  "  verify: human", "  risk: low", "  depends_on: []", "  status: queued",
  "  files:", `    - ${SOURCE}`, `    - ${SUITE}`, "  acceptance:",
  ...CLAIMS.flatMap((claim, i) => [`    - claim: ${claim}`, `      proof: "${TITLE_PROOFS[i]}"`]),
  "",
].join("\n");

const amend = (proofs: readonly string[], files_add: string[] = []) => `REDESIGN: ${JSON.stringify({
  verdict: "amend", files_add, proofs: proofs.map((proof, i) => ({ criterion: i + 1, proof })),
  amendment: "Exercise the entry point with valid and invalid records.", reason: "Cover both outcomes of the entry point.",
})}`;

function fixture(t: TestContext, answers: readonly string[], ids = [ID]) {
  const { dir: root } = gitRepo({ scope: t, kind: "redesign-repair" });
  for (const dir of ["plan/tasks.d", "src/lib", "test/gardeners", "state"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
  writeFileSync(join(root, SOURCE), "export {};\n");
  writeFileSync(join(root, SUITE), [
    'import { test } from "node:test";', ...TITLES.map((title) => `test(${JSON.stringify(title)}, () => {});`), "",
  ].join("\n"));
  const rows: Record<string, unknown>[] = ids.flatMap((id, i) => ["2026-12-04T10:30:00Z", "2026-12-04T11:50:00Z"]
    .map((ts) => ({ step: "sweep.disposed", ts, pr_number: 100 + i, task_id: id, head_sha: PIN,
      disposition: "refused-escalate", reason: "fix needs design at this exact head" })));
  const prompts: string[] = [];
  const proposed: Array<{ input: TaskFileInput; pin: string }> = [];
  const deps: GardenerDeps = {
    repoRoot: root, stateDir: join(root, "state"), clock, seed: 1,
    log: (step, fields) => { rows.push({ ...fields, step, ts: clock.iso() }); },
    mergedPlanLint: () => undefined,
    openWorkspace: () => ({ root, land: () => assert.fail("the record belongs to the ops catalog"), dispose: () => {} }),
  };
  const shards = new Map(ids.map((id) => [id, SHARD.replace(ID, id)]));
  const records = new Map(ids.map((id) => [shards.get(id)!, RECORD.replace(ID, id)]));
  const ops: PlanOpsRead = { outcome: "ok", pin: PIN, shards, sources: records,
    tasks: [...records].flatMap(([path, text]) => parseTasksFromYaml(text, path)) };
  const overrides = {
    ledger: (steps: readonly string[], since: string) => rows.filter((r) => steps.includes(String(r.step)) && String(r.ts) >= since),
    judgeText: async (prompt: string) => {
      prompts.push(prompt);
      return answers[prompts.length - 1] ?? assert.fail("unexpected extra draft request");
    },
  };
  const sources = buildRedesignSources(deps, overrides, ops);
  const [candidate] = redesignCandidates(sources);
  assert.ok(candidate);
  const rendered = (answer: string, date: string) => {
    const draft = parseRedesignAnswer(answer);
    assert.equal(draft.verdict, "amend");
    const edited = applyRedesignEdit(RECORD, SHARD, draft.edit, candidate.signature, date);
    assert.ok("text" in edited);
    return edited.text;
  };
  const run = () => runGardenAsync(redesignGardenSpec(deps, overrides, {
    read: async () => ops,
    land: (inputs, pin) => { proposed.push(...inputs.map((input) => ({ input, pin }))); },
  }), deps);
  return { run, rendered, sources, prompts, proposed, judged: () => rows.filter((r) => r.step === REDESIGN_JUDGED_STEP) };
}

test("W1-T16027 criterion 1: the Architect repairs a shared whole-file proof before proposing the amendment", async (t) => {
  const shared = `unit test: ${SUITE}`;
  const refused = amend([shared, shared]);
  const w = fixture(t, [refused, amend(TITLE_PROOFS)]);
  const lint = w.sources.landingRefusal(SHARD, w.rendered(refused, "0000-00-00"), RECORD);
  assert.ok(lint);
  assert.match(lint, /Because this is a whole-file unit-test proof/);

  await w.run();

  assert.equal(w.prompts.length, 2);
  assert.ok(w.prompts[1]!.includes(refused));
  assert.ok(w.prompts[1]!.includes(lint));
  assert.match(w.prompts[1]!, /per-criterion test titles/);
  assert.equal(w.proposed.length, 1);
  const [edited] = parseTasksFromYaml(w.proposed[0]!.input.content, SHARD);
  assert.deepEqual(edited?.acceptance, CLAIMS.map((claim, i) => ({ claim, proof: TITLE_PROOFS[i] })));
  assert.deepEqual(w.judged(), []);
});

test("W1-T16027 criterion 2: the Architect repairs a missing source path or records both lint refusals", async (t) => {
  const refused = amend([], [MISSING]);
  const lint = `files_add ${MISSING} is not an existing file and is not a new test`;
  const repaired = fixture(t, [refused, amend([])]);
  await repaired.run();
  assert.equal(repaired.prompts.length, 2);
  assert.ok(repaired.prompts[1]!.includes(refused));
  assert.ok(repaired.prompts[1]!.includes(lint));
  assert.match(repaired.prompts[1]!, /files_add may name only existing files or new tests/);
  assert.equal(repaired.proposed.length, 1);
  assert.deepEqual(parseTasksFromYaml(repaired.proposed[0]!.input.content, SHARD)[0]?.files, [SOURCE, SUITE]);
  assert.deepEqual(repaired.judged(), []);

  const shared = `unit test: ${SUITE}`;
  const stillRefused = amend([shared, shared]);
  const rejected = fixture(t, [refused, stillRefused]);
  const secondLint = rejected.sources.landingRefusal(SHARD, rejected.rendered(stillRefused, "0000-00-00"), RECORD);
  assert.ok(secondLint);
  assert.match(secondLint, /shared-proof/);
  await rejected.run();
  assert.equal(rejected.prompts.length, 2);
  assert.deepEqual(rejected.proposed, []);
  const judged = rejected.judged();
  assert.equal(judged.length, 1);
  assert.equal(judged[0]?.outcome, "refused");
  assert.ok(String(judged[0]?.reason).includes(lint));
  assert.ok(String(judged[0]?.reason).includes(secondLint));
});

test("W1-T16027 criterion 3: the first lint-clean draft is proposed unchanged with one model call", async (t) => {
  const draft = amend(TITLE_PROOFS);
  const w = fixture(t, [draft]);
  const expected = w.rendered(draft, "2026-12-04");
  await w.run();
  assert.equal(w.prompts.length, 1);
  assert.deepEqual(w.proposed.map(({ input, pin }) => [input.relPath, input.content, pin]), [[SHARD, expected, PIN]]);
  assert.deepEqual(w.judged(), []);
});

test("the pass leaves a second refused candidate eligible when it has spent its repair", async (t) => {
  const other = "W1-T14975";
  const refused = amend([], [MISSING]);
  const w = fixture(t, [refused, amend([]), refused], [ID, other]);
  await w.run();
  assert.equal(w.prompts.length, 3);
  assert.match(w.prompts[2]!, /TASK W1-T14975/);
  assert.deepEqual(w.proposed.map(({ input }) => input.relPath), [SHARD]);
  assert.deepEqual(w.judged(), []);
  assert.ok(redesignCandidates(w.sources).some((candidate) => candidate.id === other));
});
