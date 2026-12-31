import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ciFrictionGardenSpec } from "#src/lib/ci-friction-gardener.js";
import { fixedClock } from "#src/lib/clock.js";
import {
  foldGardenEffects, GARDEN_RECORD_WEIGHT, gardenStatePath, readGardenState, runGarden,
  type GardenAction, type GardenCheckout, type GardenEffect, type GardenSpec, type PrState,
} from "#src/lib/gardener.js";
import { scoutGardenSpec } from "#src/lib/scout-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const AT = Date.parse("2026-12-28T00:00:00Z");
const PR = "https://github.com/acme/demo/pull/1";
type Class = "draft";

/** One pass of a garden whose last filing now stands at `pr`; with `work` it also files a new one. */
function pass(pr: PrState, measuredLater: boolean, work = false) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t19759-`));
  const path = gardenStatePath(dir, "demo");
  const pending = { prUrl: PR, actionClass: "draft", baseline: { trials: 0, successes: 0 } };
  writeFileSync(path, JSON.stringify({ classes: { draft: { alpha: 30, beta: 10 } }, ...(work ? {} : { pending }), pendingRecordedAt: fixedClock(AT).iso() }));
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const bodies: string[] = [];
  const spec: GardenSpec<Class, null, GardenAction<Class>, GardenCheckout> = {
    name: "demo", classes: ["draft"], review: { draft: "a filing is a judgement call." }, ...(measuredLater ? { measuredLater: ["draft"] as const } : {}),
    cheapFingerprint: () => "now", inventory: () => null, fingerprint: () => "f", scorecard: () => ({}),
    candidates: () => (work ? [{ class: "draft", target: "a", reason: "r" }] : []),
    apply: () => ({ paths: ["plan/a.yaml"], title: "chore: file a task", body: "the filing" }),
  };
  runGarden(spec, { stateDir: dir, repoRoot: dir, clock: fixedClock(AT), seed: 1, prState: () => pr, log: (step, extra) => void rows.push({ step, extra }),
    openWorkspace: () => ({ root: dir, land: ({ body }) => { bodies.push(body); return PR; }, dispose: () => {} }) });
  const state = readGardenState(path, spec.classes);
  return { record: state.classes.draft, pending: state.pending, bodies, steps: rows.filter((r) => /judged|released/.test(r.step)) };
}

test("W1-T19759 criterion 1: a merged filing of a class that is measured later credits nothing and frees the class", () => {
  const merged = pass("merged", true);
  assert.deepEqual([merged.record, merged.pending], [{ alpha: 30, beta: 10 }, undefined]);
  assert.deepEqual(merged.steps, [{ step: "demo.pending_released", extra: { pr_url: PR, action_class: "draft", reason: "merged; the filed work is measured later" } }]);
});

test("W1-T19759 criterion 2: the scout and the CI friction gardener wait for the measured effect of their filings", () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t19759-`));
  const deps = { stateDir: dir, repoRoot: dir, clock: fixedClock(AT), log: () => {}, openWorkspace: () => { throw new Error("no landing"); } };
  assert.deepEqual(scoutGardenSpec(deps, { mintTaskId: () => "W1-T1" }).measuredLater, ["file-uncovered-symptom"]);
  assert.deepEqual(ciFrictionGardenSpec(deps, { mintTaskId: () => "W1-T1", planState: () => ({ tasks: [] }), ledgerRecords: () => [],
    ownerSearch: { filesContaining: () => [], fileExists: () => false } }).measuredLater, ["draft"]);
});

const effect = (verdict: "credit" | "debit", n: number, kind: GardenEffect["kind"] = "effect"): GardenEffect =>
  ({ id: `${kind}:${n}`, actionClass: "draft", verdict, kind, at: fixedClock(AT).iso(), sequence: n });
const fold = (alpha: number, beta: number, effects: GardenEffect[], measuredLater: Class[] = ["draft"]) =>
  foldGardenEffects({ classes: { draft: { alpha, beta } } }, effects, measuredLater).state.classes.draft;

test("W1-T19759 criterion 3: an old record keeps its mean when effects start to count, and a run of failures then moves it", () => {
  const share = (c: { alpha: number; beta: number }): number => c.alpha / (c.alpha + c.beta);
  const first = fold(300, 20, [effect("credit", 1)]);
  assert.ok(Math.abs(first.alpha + first.beta - (GARDEN_RECORD_WEIGHT + 1)) < 1e-9);
  assert.ok(share(first) >= 300 / 320, "a credit never lowers a record");
  assert.ok(share(fold(300, 20, [effect("debit", 1)])) > 0.85, "one failure does not cost a class its place");
  const failing = fold(300, 20, Array.from({ length: 16 }, (_, i) => effect("debit", i + 1)));
  assert.ok(share(failing) < 0.5, `16 failures in a row bring it below even odds, not ${share(failing)}`);
  assert.deepEqual(fold(3, 1, [effect("debit", 1)]), { alpha: 3, beta: 2 }, "a young record is not scaled");
  assert.deepEqual(fold(300, 20, [effect("debit", 1)], []), { alpha: 300, beta: 21 }, "a class judged by its merges keeps its whole record");
  assert.deepEqual(fold(300, 20, [effect("debit", 1, "churn")]), { alpha: 300, beta: 21 }, "a repeated change is no measured effect");
});

test("W1-T19759 criterion 4: the pull request of such a class says that its merge credits nothing", () => {
  const [later] = pass("open", true, true).bodies;
  assert.match(later!, /Judged by its effect\..*A merge alone credits nothing\.\n\nthe filing$/s);
  assert.match(pass("open", false, true).bodies[0]!, /a merge credits the class, a close debits it\./);
});

test("W1-T19759 criterion 5: a closed filing is still a debit, and a class judged by its merge keeps its credit", () => {
  assert.deepEqual(pass("closed", true).record, { alpha: 30, beta: 11 });
  assert.deepEqual(pass("merged", false).record, { alpha: 31, beta: 10 });
  assert.deepEqual(pass("closed", false).record, { alpha: 30, beta: 11 });
});
