import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { runGardenAsync, startGarden, type GardenerDeps } from "#src/lib/gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { REDESIGN_JUDGED_STEP, redesignGardenSpec } from "#src/lib/redesign-gardener.js";

test("W1-T12441: redesign.gardener_failed no longer recurs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-redesign-null-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const id = "W1-T1";
  const shard = "plan/tasks.d/W1-T1-example.yaml";
  const clock = fixedClock(Date.UTC(2026, 10, 10, 16));
  const text = [
    `- id: ${id}`,
    '  title: "Example task held for redesign"',
    "  repo: remudero",
    "  depends_on: []",
    "  type: implement",
    "  verify: auto",
    "  risk: low",
    "  priority: 1",
    "  status: queued",
    "  attempts: 0",
    "  # refusal-amendment (W1-T1, run example, 2026-11-10T14:00:00.000Z): amend the scope",
    "",
  ].join("\n");
  const tasks = parseTasksFromYaml(text, shard);
  const rows: Array<{ step: string; fields?: Record<string, unknown> }> = [];
  const deps: GardenerDeps = {
    stateDir: root,
    repoRoot: root,
    clock,
    log: (step, fields) => rows.push({ step, fields }),
    openWorkspace: () => assert.fail("an unparseable answer must never open a filing workspace"),
  };
  const spec = redesignGardenSpec(deps, {
    plan: () => ({ all: tasks, open: tasks, shards: new Map([[id, shard]]) }),
    readShard: () => text,
    ledger: (steps) => rows.filter(({ step }) => steps.includes(step)).map(({ step, fields }) => ({ step, ...fields })),
    judgeText: async () => "REDESIGN: null",
  });

  const result = await runGardenAsync(spec, deps);

  assert.equal(result.ran, true);
  const verdict = rows.find(({ step }) => step === REDESIGN_JUDGED_STEP)?.fields;
  assert.equal(verdict?.task_id, id);
  assert.equal(verdict?.outcome, "unparseable");
  assert.equal(verdict?.reason, "REDESIGN: needs a JSON object");
});

const SHARD = [
  "- id: W1-T1",
  '  title: "Example"',
  "  repo: remudero",
  "  depends_on: []",
  "  type: implement",
  "  verify: auto",
  "  risk: low",
  "  priority: 1",
  "  # refusal-amendment (W1-T1, run example, 2026-12-27T10:00:00.000Z): repair the proof",
  "  status: queued",
  "  attempts: 0",
  "  files:",
  "    - src/a.ts",
  "  acceptance:",
  '    - claim: "it works"',
  '      proof: "unit test: it works"',
  "",
].join("\n");

test("W1-T18740: redesign.gardener_failed no longer recurs", async (t) => {
  // judgeText supplies external model output in production; the parser accepts these integer criteria.
  for (const criterion of [0, 2, -1, Number.MAX_SAFE_INTEGER]) {
    await t.test(`criterion ${criterion}`, async (t) => {
      const root = mkdtempSync(join(tmpdir(), "rmd-redesign-criterion-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const shard = "plan/tasks.d/W1-T1-example.yaml";
      mkdirSync(join(root, "plan/tasks.d"), { recursive: true });
      writeFileSync(join(root, shard), SHARD);
      const tasks = parseTasksFromYaml(SHARD, shard);
      const clock = fixedClock(Date.UTC(2026, 11, 27, 12));
      const rows: Array<Record<string, unknown>> = [];
      let judged = 0;
      const deps: GardenerDeps = {
        stateDir: join(root, "state"), repoRoot: root, clock,
        log: (step, fields) => rows.push({ ...fields, step, ts: clock.iso() }),
        openWorkspace: () => assert.fail("a refused proof must not open a filing workspace"),
      };
      const spec = redesignGardenSpec(deps, {
        plan: () => ({ all: tasks, open: tasks, shards: new Map([["W1-T1", shard]]) }),
        ledger: (steps) => rows.filter((row) => steps.includes(String(row.step))),
        judgeText: async () => {
          judged++;
          return `REDESIGN: ${JSON.stringify({ verdict: "amend", files_add: [],
            proofs: [{ criterion, proof: "unit test: it works better" }], amendment: "Repair the proof.", reason: "The proof is missing." })}`;
        },
      });

      const result = await runGardenAsync(spec, deps);

      assert.equal(result.ran, true);
      assert.equal(judged, 2, "both the initial draft and its one repair are refused without throwing");
      const verdict = rows.find((row) => row.step === REDESIGN_JUDGED_STEP);
      assert.equal(verdict?.task_id, "W1-T1");
      assert.equal(verdict?.outcome, "refused");
      const reason = `proof for criterion ${criterion}, which the task does not have`;
      assert.equal(verdict?.reason, `Initial draft refused\n${reason}\nRepair refused\n${reason}`);
    });
  }
});

test("W1-T18740: the symptom is still recorded when its failure occurs", { timeout: 10_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-redesign-failure-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const shard = "plan/tasks.d/W1-T1-example.yaml";
  const tasks = parseTasksFromYaml(SHARD, shard);
  const rows: Array<{ step: string; fields?: Record<string, unknown> }> = [];
  let recorded!: () => void;
  const failure = new Promise<void>((resolve) => { recorded = resolve; });
  const deps: GardenerDeps = {
    stateDir: join(root, "state"), repoRoot: root, clock: fixedClock(Date.UTC(2026, 11, 27, 12)),
    log: (step, fields) => {
      rows.push({ step, fields });
      if (step === "redesign.gardener_failed") recorded();
    },
    openWorkspace: () => assert.fail("no workspace"),
  };
  const spec = redesignGardenSpec(deps, {
    // The production readShard default throws if the catalog names a shard that disappears before it is read.
    plan: () => ({ all: tasks, open: tasks, shards: new Map([["W1-T1", shard]]) }),
    ledger: () => [], judgeText: async () => assert.fail("an unreadable shard must not reach the judge"),
  });
  const { stop } = startGarden(spec, deps, 60_000);
  t.after(stop);
  await failure;
  const failures = rows.filter(({ step }) => step === "redesign.gardener_failed");
  assert.equal(failures.length, 1);
  assert.match(String(failures[0]!.fields?.error), /ENOENT/);
  assert.ok(String(failures[0]!.fields?.error).includes(join(root, shard)));
});
