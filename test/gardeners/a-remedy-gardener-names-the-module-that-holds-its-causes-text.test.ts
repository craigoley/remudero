import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { FIX_LANE_CODE, FIX_LANE_LADDER, fixLaneInventoryOf } from "#src/lib/fix-lane-gardener.js";
import { gitCiFrictionOwnerSearch } from "#src/lib/ci-friction-gardener.js";
import { draftShard, FLOW_LADDER, type FlowAction, type LadderKind } from "#src/lib/flow-remedy-gardener.js";
import type { OwnerSearch } from "#src/lib/ci-friction-remedy.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.UTC(2026, 11, 12, 12);
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
const MAP = "scripts/record-rule-suite-reads.mjs";
const STRIKE = "stood-down:rung.strike:branch moved by a non-rung push";
const SCOPE = "commit-refused:non-test paths need scope (shard-not-found: <task>)";

// The fix.stood_down and fix.commit_refused rows `rmd fix` writes, with the reasons src/cli/commands/fix.ts builds.
const STRIKE_ROW: LedgerRecord = {
  step: "fix.stood_down", pr_number: 21880, ts: at(-5), site: "rung.strike", strike: 2,
  head_sha: "4be1f0c9d2a7e85b13f6c0a9d4e2b7c1f8a3d5e6",
  reason: "branch moved by a non-rung push — head is now 4be1f0c9d2a7e85b13f6c0a9d4e2b7c1f8a3d5e6 (author: a-maintainer), " +
    "not the 9f1c2e4b7a0d36e58c21b4f7a9e0d3c6b5a8f1e2 this rung last pushed",
};
const SCOPE_ROW: LedgerRecord = {
  step: "fix.commit_refused", pr_number: 21915, ts: at(-4), round_id: "DAEMON-1797100000000:3:2", strike: 1, round: 2,
  head_sha: "0d9e8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d", reason: "non-test paths need scope (shard-not-found: W1-T16702)",
  scope_amendment_refusal: "shard-not-found", scope_amendment_refusal_detail: "W1-T16702",
};
const SUITE_ROW: LedgerRecord = {
  step: "fix.commit_refused", pr_number: 21940, ts: at(-3), round_id: "DAEMON-1797100000000:4:1", strike: 1, round: 1,
  head_sha: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b", reason: "affected-suite-red",
};

/** The action the fix-lane ladder drafts for one production-shaped ledger row. */
function fixLaneAction(row: LedgerRecord, key: string): FlowAction {
  const inventory = fixLaneInventoryOf([row], [], new Map(), { ok: true, interventions: [] }, NOW);
  assert.ok(inventory.next, `the row prices one draftable cause: ${JSON.stringify(inventory.ladder)}`);
  assert.equal(inventory.next.price.key, key);
  return inventory.next;
}

/** The owner the drafted record names: its first file and its `Source owner:` rationale line. */
function ownerOf(action: FlowAction, search: OwnerSearch, kind: LadderKind = FIX_LANE_LADDER) {
  const task = loadPlanFromYaml(draftShard(action, "W1-T96789", search, kind), `${kind.stem}:W1-T96789`).tasks[0]!;
  const line = /Source owner: (.+?)\. Top five/.exec(task.rationale ?? "")?.[1];
  return { file: task.files![0], line };
}

/** The production owner search over this checkout's own committed tree (HEAD: a CI checkout may have no origin/main). */
function realSearch() {
  const calls: string[] = [];
  const search = gitCiFrictionOwnerSearch(args => execFileSync("git", ["-C", REPO_ROOT, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }), "HEAD");
  return { calls, search: { ...search, filesContaining: (term: string) => { calls.push(term); return search.filesContaining(term); } } };
}

test("W1-T16789 criterion 1: the live strike and scope causes are owned by src/cli/commands/fix.ts, the module holding their reason text", () => {
  for (const [row, key] of [[STRIKE_ROW, STRIKE], [SCOPE_ROW, SCOPE]] as const) {
    const { calls, search } = realSearch();
    const owner = ownerOf(fixLaneAction(row, key), search);
    assert.equal(owner.file, "src/cli/commands/fix.ts", `${key}: searched ${JSON.stringify(calls)}`);
    assert.equal(owner.line, "src/cli/commands/fix.ts", key);
    assert.notEqual(owner.file, MAP, key);
    assert.ok(!calls.includes(key.split(":")[0]!), `${key}: a reason segment is found before the bare label: ${JSON.stringify(calls)}`);
  }
});

// Lines shaped like the generated map's: every label match sits inside a listed test path.
const MAP_TEXT = [
  "export const SUITE_READS = {",
  `  "test/a-stood-down-fix-rung-re-derives-its-remedy.test.ts": {"sha256":"a8","roots":["src/lib/sweep.ts","test/helpers/gh-shim.ts"]},`,
  `  "test/gardeners/fix-lane-stood-down-rung-evidence.test.ts": {"sha256":"b9","roots":["src/cli/commands/fix.ts"]},`,
  `  "test/fix-lane-commit-refused-the-worker-changed-nothing.test.ts": {"sha256":"c1","roots":["src/run-task.ts"]},`,
  `  "test/a-rung.strike-round-records-its-head.test.ts": {"sha256":"d2","roots":["src/cli/commands/fix.ts"]},`,
  `  "test/an-affected-suite-red-round-is-refused.test.ts": {"sha256":"e3","roots":["src/cli/commands/fix.ts"]},`,
  "};",
].join("\n");
const SOURCE: Record<string, string> = {
  [MAP]: MAP_TEXT,
  "src/lib/sweep.ts": `    if (disposition === "stood-down") return { blocker: "stood-down", rung: "rung.strike" };\nconst refused = "affected-suite-red";`,
};

/** A search shaped like git grep -c -w: the map out-counts the real source module on every term it lists. */
function stubSearch(hits: Record<string, Array<{ file: string; hits: number }>>): OwnerSearch & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    filesContaining: term => { calls.push(term); return hits[term] ?? []; },
    fileExists: () => true,
    readSource: file => SOURCE[file],
  };
}

test("W1-T16789 criterion 2: a file whose every match lies inside a listed test path is never the owner, at any step", () => {
  // The whole-reason step.
  const suite = stubSearch({ "affected-suite-red": [{ file: MAP, hits: 30 }, { file: "src/lib/sweep.ts", hits: 1 }] });
  assert.equal(ownerOf(fixLaneAction(SUITE_ROW, "commit-refused:affected-suite-red"), suite).file, "src/lib/sweep.ts");
  // A reason segment.
  const segment = stubSearch({ "rung.strike": [{ file: MAP, hits: 9 }, { file: "src/lib/sweep.ts", hits: 1 }] });
  assert.equal(ownerOf(fixLaneAction(STRIKE_ROW, STRIKE), segment).file, "src/lib/sweep.ts");
  assert.deepEqual(segment.calls, ["rung.strike:branch moved by a non-rung push", "branch moved by a non-rung push", "rung.strike"]);
  // The bare label.
  const label = stubSearch({ "stood-down": [{ file: MAP, hits: 22 }, { file: "src/lib/sweep.ts", hits: 12 }] });
  assert.equal(ownerOf(fixLaneAction(STRIKE_ROW, STRIKE), label).file, "src/lib/sweep.ts");
  assert.deepEqual(label.calls, ["rung.strike:branch moved by a non-rung push", "branch moved by a non-rung push", "rung.strike", "stood-down"]);
  // The map alone, at the label: it is still never named; the ladder's fallback owns the cause.
  const only = stubSearch({ "commit-refused": [{ file: MAP, hits: 22 }] });
  const fallback = ownerOf(fixLaneAction(SCOPE_ROW, SCOPE), only).file!;
  assert.ok(FIX_LANE_CODE.includes(fallback), `the ladder's own fallback module, never the map: ${fallback}`);
  // Against this checkout's real tree: a label whose reason no module holds is owned by a module, never a test-path list.
  for (const label of ["stood-down", "commit-refused"]) {
    const { calls, search } = realSearch();
    const action = fixLaneAction(STRIKE_ROW, STRIKE);
    const key = `${label}:zz-w1t16789-held-by-no-module`;
    const owner = ownerOf({ ...action, price: { ...action.price, key }, origin: `fix-lane:${key}`, target: `fix-lane:${key}` }, search);
    assert.deepEqual(calls, ["zz-w1t16789-held-by-no-module", label], key);
    assert.match(owner.file!, /^src\/.+\.ts$/, `${key}: ${owner.file}`);
    assert.notEqual(owner.file, MAP, key);
  }
});

test("W1-T16789 criterion 3: owners already right are unchanged, and a cause no module holds still refuses", () => {
  // A cause whose whole reason a source module holds: one search, the same module.
  const suite = realSearch();
  assert.equal(ownerOf(fixLaneAction(SUITE_ROW, "commit-refused:affected-suite-red"), suite.search).file, "src/cli/commands/fix.ts");
  assert.deepEqual(suite.calls, ["affected-suite-red"]);
  // A PR blocker with a declared owner: its module, and no text search at all.
  const base = fixLaneAction(STRIKE_ROW, STRIKE);
  const blocked: FlowAction = { ...base, price: { ...base.price, key: "base-red:required checks red", owners: ["main-health"] },
    charges: base.charges.map(c => ({ ...c, owner: "main-health" })), origin: "flow-blocker:base-red:required checks red" };
  const declared = realSearch();
  const owner = ownerOf(blocked, declared.search, FLOW_LADDER);
  assert.equal(owner.file, "src/lib/sweep.ts");
  assert.equal(owner.line, "main-health → src/lib/sweep.ts");
  assert.deepEqual(declared.calls, []);
  // A cause neither its reason, a segment nor its label names anywhere in source still has no owner.
  const key = "zz-w1t16789-unheld-label:zz-w1t16789-unheld reason (shard-not-found: <task>)";
  const none = realSearch();
  assert.throws(() => draftShard({ ...base, price: { ...base.price, key }, origin: `flow-blocker:${key}` }, "W1-T96789", none.search, FLOW_LADDER),
    /flow gardener: no source owner found for zz-w1t16789-unheld-label:/);
  assert.equal(none.calls[0], "zz-w1t16789-unheld reason (shard-not-found: <task>)", "the whole reason is searched first");
  assert.equal(none.calls.at(-1), "zz-w1t16789-unheld-label", "the bare label is searched last");
});
