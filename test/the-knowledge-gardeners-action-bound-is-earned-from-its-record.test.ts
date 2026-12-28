import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { type GardenState } from "#src/lib/gardener.js";
import { GARDEN_ACTION_CLASSES, GARDEN_LOG, gardenerStatePath, runGardenPass, type GardenActionClass } from "#src/lib/knowledge-gardener.js";
import { learningUsagePath } from "#src/lib/knowledge-value.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}-${String(i + 1).padStart(2, "0")}`);
const likely = ids("likely", 9);
const certain = ids("sure", 5);
const typical = ids("typical", 16);
const record = { alpha: 20, beta: 4 };
const prUrl = "https://github.com/acme/remudero/pull/9";

interface Entry {
  id: string;
  fact?: string;
  lifecycle?: "active" | "superseded";
}

async function pass(t: TestContext, opts: {
  acting: "merge" | "retire";
  state: { classes: Partial<GardenState<GardenActionClass>["classes"]>; pending?: GardenState<GardenActionClass>["pending"] };
  history?: string[];
  entries?: Entry[];
}) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-allowance-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const shardPath = join(root, "learnings", "core.yaml");
  const logPath = join(root, GARDEN_LOG);
  mkdirSync(stateDir);
  mkdirSync(dirname(shardPath));
  mkdirSync(dirname(logPath));
  const usage = Object.fromEntries([
    ...likely.map((id) => [id, { offered: 20, used: 12 }]),
    ...certain.map((id) => [id, { offered: 400, used: 0 }]),
    ...typical.map((id) => [id, { offered: 100, used: 80 }]),
  ]);
  const entries = [...Object.keys(usage).map((id): Entry => ({ id })), ...(opts.entries ?? [])];
  writeFileSync(shardPath, entries.map(({ id, fact = id, lifecycle = "active" }) =>
    `- id: ${id}\n  subsystem: t\n  lifecycle: ${lifecycle}\n  files: [src/x.ts]\n  fact: ${fact}\n  src: t\n`).join(""));
  writeFileSync(learningUsagePath(stateDir), JSON.stringify(usage));
  writeFileSync(gardenerStatePath(stateDir), JSON.stringify(opts.state));
  if (opts.history) writeFileSync(logPath, ["# Knowledge garden log", "", "## Pass 2026-10-12T00:00:00.000Z", ...opts.history, ""].join("\n"));
  for (const cls of GARDEN_ACTION_CLASSES.filter((cls) => cls !== opts.acting)) writeFileSync(join(stateDir, `KNOWLEDGE_OFF-${cls}`), "");
  const rows: Array<{ step: string; extra: Record<string, unknown> | undefined }> = [];
  const result = await runGardenPass({
    stateDir, repoRoot: root, seed: 3, clock: fixedClock(Date.parse("2026-10-13T00:00:00.000Z")),
    prState: () => "closed",
    openWorkspace: () => ({ root, refreshAssertions: () => [], land: () => prUrl, dispose: () => {} }),
    log: (step, extra) => rows.push({ step, extra }),
  });
  assert.equal(result.prUrl, prUrl);
  const shard = readFileSync(shardPath, "utf8");
  const log = readFileSync(logPath, "utf8");
  const acted = [...shard.matchAll(new RegExp(`# knowledge gardener: ${opts.acting} (\\S+)`, "g"))].map((m) => m[1]!).sort();
  const allowances = rows.filter((row) => row.step === "knowledge.action_allowance").map((row) => row.extra);
  return { acted, allowances, log, result };
}

test("W1-T9035: the allowance grows with the judged record of its class", async (t) => {
  const stronger = await pass(t, { acting: "retire", state: { classes: { retire: record } } });
  assert.deepEqual(stronger.acted, certain);
  assert.deepEqual(stronger.result.scorecard?.deferred?.toSorted(), likely.map((id) => `retire ${id}`));
  const fresh = await pass(t, { acting: "retire", state: { classes: {} } });
  assert.deepEqual(fresh.acted, certain.slice(0, 3));
});

test("W1-T9035: a debit or an undone action lowers the allowance", async (t) => {
  const state = { classes: { retire: record } };
  const debited = await pass(t, { acting: "retire", state: { ...state, pending: {
    prUrl: "https://github.com/acme/remudero/pull/8", actionClass: "retire", baseline: { trials: 0, successes: 0 },
  } } });
  assert.deepEqual(debited.acted, certain.slice(0, 4));
  assert.equal(debited.allowances[0]?.beta, 5);

  const past = ids("past", 20);
  const history = (targets: string[]) => targets.map((id) => `- retire ${id}: Past action.`);
  const reversed = await pass(t, {
    acting: "retire", state,
    entries: [...past.slice(0, 2).map((id) => ({ id })), { id: "still-retired", lifecycle: "superseded" }],
    history: [...history([...past.slice(0, 2), past[0]!, "still-retired", "missing"]),
      "- merge sure-01 into sure-02: Another class.", "- deferred retire sure-02: An action that was never taken."],
  });
  assert.deepEqual(reversed.acted, certain.slice(0, 3));
  assert.deepEqual(reversed.allowances[0]?.undone_targets, past.slice(0, 2));

  const floored = await pass(t, { acting: "retire", state, entries: past.map((id) => ({ id })), history: history(past) });
  assert.deepEqual(floored.acted, certain.slice(0, 1));
  assert.equal(floored.allowances[0]?.allowance, 1);
});

test("W1-T9035: the pass ledgers its allowance and why", async (t) => {
  const retired = await pass(t, { acting: "retire", state: { classes: { retire: record } } });
  const retireReason = "posterior odds of a good retire: floor(20 / (4 + 0)) = 5";
  assert.deepEqual(retired.allowances, [{
    class: "retire", allowance: 5, alpha: 20, beta: 4, undone: 0, undone_targets: [],
    candidates: 14, kept: 5, deferred: 9, reason: retireReason,
  }]);
  for (const id of likely) assert.ok(retired.log.includes(`- deferred retire ${id}: over this pass's allowance of 5 (${retireReason}).`));

  const pairs = ["apple", "berry", "lemon", "melon", "peach"];
  const entries = pairs.flatMap((fruit) => [
    { id: `${fruit}-old`, fact: `${fruit} picking season` },
    { id: `${fruit}-new`, fact: `${fruit} picking season` },
  ]);
  const merged = await pass(t, {
    acting: "merge", state: { classes: { merge: { alpha: 12, beta: 2 }, retire: record } },
    entries, history: ["- merge berry-old into earlier-berry: Past action."],
  });
  assert.deepEqual(merged.acted, pairs.slice(0, 4).map((fruit) => `${fruit}-new`));
  assert.equal(merged.allowances.length, 2);
  assert.deepEqual(merged.allowances.find((row) => row?.class === "merge"), {
    class: "merge", allowance: 4, alpha: 12, beta: 2, undone: 1, undone_targets: ["berry-old"],
    candidates: 5, kept: 4, deferred: 1, reason: "posterior odds of a good merge: floor(12 / (2 + 1)) = 4",
  });
  assert.deepEqual(merged.allowances.find((row) => row?.class === "retire"), retired.allowances[0]);
});
