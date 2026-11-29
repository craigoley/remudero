import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { GardenCheckout, GardenPlan } from "#src/lib/gardener.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";
import { SCOUT_WINDOW_MS, scoutGardenSpec, type ScoutAction, type ScoutClass } from "#src/lib/scout-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const NOW = Date.UTC(2026, 10, 26);
const WRITER = "src/lib/fixture.ts";
const FRESH = "fresh.run_failed";
const SECOND = "second.run_failed";
const DRAFT = "draft.run_failed";
const DRAFT_PATH = "plan/tasks.d/W1-T20-scout-draft-run-failed.yaml";
const MISSING = "missing.run_failed";
const MISSING_PATH = "plan/tasks.d/W1-T21-scout-missing-run-failed.yaml";
const FRESH_PATH = "plan/tasks.d/W1-T30-scout-fresh-run-failed.yaml";
const TEST_PATH = "test/gardeners/scout-draft-run-failed.test.ts";

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function draft(id: string, step: string): string {
  const testPath = `test/gardeners/scout-${step.replace(/[._]/g, "-")}.test.ts`;
  return [
    `- id: ${id}`, `  title: "Fix ${step}"`, "  repo: remudero", "  depends_on: []",
    "  type: implement", "  verify: human", "  risk: low", "  priority: 3",
    "  status: queued", "  attempts: 0", "  author_class: machine", `  origin: "scout:${step}"`,
    `  files: [${testPath}]`, "  acceptance:", `    - claim: ${step} stops recurring`,
    `      proof: "grep: a regression test in ${testPath}"`, "",
  ].join("\n");
}

function fixture(t: TestContext, opts: { missing?: boolean; fresh?: string[] } = {}) {
  const repo = gitRepo({ scope: t, kind: "t9267-scout" });
  const root = mkdtempSync(join(tmpdir(), "rmd-t9267-garden-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const writer = `log("${DRAFT}");\nlog("${MISSING}");\n`;
  put(repo.dir, WRITER, writer);
  put(root, WRITER, writer);
  repo.git("add", WRITER);
  const original = draft("W1-T20", DRAFT);
  put(repo.dir, DRAFT_PATH, original);
  put(root, DRAFT_PATH, original);
  const open = loadPlanFromYaml(original, DRAFT_PATH).tasks;
  const shards = new Map([["W1-T20", DRAFT_PATH]]);
  if (opts.missing) {
    const text = draft("W1-T21", MISSING);
    put(repo.dir, MISSING_PATH, text);
    open.push(...loadPlanFromYaml(text, MISSING_PATH).tasks);
    shards.set("W1-T21", MISSING_PATH);
  }
  const ledger = (opts.fresh ?? [FRESH]).flatMap((step, index) =>
    [0.9, 0.2, 0.1, ...(index === 0 ? [0.8] : [])].map((age) => ({
      ts: new Date(NOW - age * SCOUT_WINDOW_MS).toISOString(), step, file: WRITER,
    })));
  const logs: Array<{ step: string; fields?: Record<string, unknown> }> = [];
  const minted: string[] = [];
  const spec = () => scoutGardenSpec({
    repoRoot: repo.dir, stateDir: repo.dir, clock: fixedClock(NOW),
    openWorkspace: () => { throw new Error("unexpected workspace"); },
    log: (step, fields) => logs.push({ step, fields }),
  }, {
    mintTaskId: () => { const id = `W1-T${30 + minted.length}`; minted.push(id); return id; },
    plan: () => ({ open, all: open, shards }), ledger: () => ledger,
    mergedTasks: () => new Map(), mergedLastDay: () => 2, pricedSteps: () => new Set(), openRunTasks: () => new Set(),
  });
  const ws: GardenCheckout = { root, branch: "scout-t9267", land: () => { throw new Error("unexpected landing"); }, dispose: () => {} };
  const read = (path: string): Task => loadPlanFromYaml(readFileSync(join(root, path), "utf8"), path).tasks[0]!;
  return { root, ws, spec, read, original, logs, minted };
}

function actions(spec: ReturnType<ReturnType<typeof fixture>["spec"]>): GardenPlan<ScoutClass, ScoutAction> {
  return { actions: spec.candidates(spec.inventory(), () => 0), acting: ["file-uncovered-symptom"] };
}

test("W1-T9267 criterion 1: fresh filings and draft rewrites use separate landings", (t) => {
  const f = fixture(t);
  const first = f.spec();
  const fingerprint = first.fingerprint(first.inventory());
  const initial = first.apply(f.ws, actions(first), {});
  assert.deepEqual(initial?.paths, [FRESH_PATH], JSON.stringify(f.logs));
  assert.deepEqual(f.logs, []);
  assert.equal(readFileSync(join(f.root, DRAFT_PATH), "utf8"), f.original);

  // The previous filing can still be absent from the scout's local plan when it landed elsewhere.
  const next = f.spec();
  assert.notEqual(next.fingerprint(next.inventory()), fingerprint, "the next batch invalidates the previous pass fingerprint");
  const plan = actions(next);
  assert.deepEqual(plan.actions.map((action) => action.target), [DRAFT, FRESH]);
  assert.deepEqual(next.apply(f.ws, plan, {})?.paths, [DRAFT_PATH]);
  assert.deepEqual(f.read(DRAFT_PATH).files, [WRITER, TEST_PATH]);
  assert.deepEqual(f.minted, ["W1-T30"]);
});

test("W1-T9267 criterion 2: a draft absent from the checkout is logged and its peers still file", (t) => {
  const f = fixture(t, { missing: true });
  const first = f.spec();
  assert.deepEqual(first.apply(f.ws, actions(first), {})?.paths, [FRESH_PATH]);
  assert.deepEqual(f.logs, [{ step: "scout.record_refused", fields: {
    refused_task_id: "W1-T21", path: MISSING_PATH, symptom_step: MISSING, reason: "task file is absent from the garden checkout",
  } }]);
  assert.equal(existsSync(join(f.root, MISSING_PATH)), false);

  const next = f.spec();
  assert.deepEqual(next.apply(f.ws, actions(next), {})?.paths, [DRAFT_PATH]);
});

test("W1-T9267 criterion 3: both landings carry the original actions and preserve their scores", async (t) => {
  const f = fixture(t, { fresh: [SECOND, FRESH] });
  const spec = f.spec();
  const inventory = spec.inventory();
  const plan = actions(spec);
  assert.deepEqual(inventory.selected.map(({ step, older, newer, total }) => [step, older, newer, total]),
    [[SECOND, 2, 2, 4], [FRESH, 1, 2, 3]]);
  assert.deepEqual(plan.actions.map((a) => a.target), [DRAFT, SECOND, FRESH]);
  const score = spec.scorecard(inventory, plan);
  assert.equal(score.proposed, 2);
  assert.deepEqual(score.survival, [{ step: DRAFT, task: "W1-T20", verdict: "unmerged" }]);

  const ids = await spec.prepare!(f.ws, plan, true);
  const fresh = spec.apply(f.ws, plan, score, ids);
  assert.deepEqual(fresh?.paths, ["plan/tasks.d/W1-T30-scout-second-run-failed.yaml", "plan/tasks.d/W1-T31-scout-fresh-run-failed.yaml"]);
  const next = f.spec();
  const nextIds = await next.prepare!(f.ws, plan, true);
  assert.deepEqual(nextIds, [], "a rewrite reuses its task id even with new filings in the plan");
  const rewrites = next.apply(f.ws, plan, score, nextIds);
  assert.deepEqual(rewrites?.paths, [DRAFT_PATH]);

  const landed = [...fresh!.paths, ...rewrites!.paths].map(f.read);
  assert.deepEqual(landed.map(({ id, origin }) => [id, origin]), [["W1-T30", `scout:${SECOND}`], ["W1-T31", `scout:${FRESH}`], ["W1-T20", `scout:${DRAFT}`]]);
  assert.ok(landed.every((task) => task.files?.includes(WRITER)));
});
