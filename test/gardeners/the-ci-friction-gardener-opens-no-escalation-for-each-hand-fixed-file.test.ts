import assert from "node:assert/strict";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import {
  CI_FRICTION_RELEASE_AFTER_MS,
  ciFrictionGardenSpec, ciFrictionLadder, closeCiFrictionReleases,
  escalatedCiFrictionOrigins, releaseCiFrictionEscalations,
  type CiFrictionCausePrice, type CiFrictionHandFix, type CiFrictionIssueComment,
} from "#src/lib/ci-friction-gardener.js";
import * as friction from "#src/lib/ci-friction-gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { runGarden, type GardenerDeps } from "#src/lib/gardener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const now = Date.parse("2026-12-30T12:00:00Z");
const at = new Date(now).toISOString();
const search = { filesContaining: () => [{ file: "src/worker.ts", hits: 2 }], fileExists: () => true };
const price = (kind: CiFrictionCausePrice["cause"]["kind"], name: string, minutes = 10): CiFrictionCausePrice =>
  ({ cause: { kind, name }, minutes, rounds: 2, prs: 2 });
const walk = (priced: CiFrictionCausePrice[], escalated = new Set<string>(), ownerSearch = search) => ciFrictionLadder({
  priced, rounds: priced.map(item => ({ pr: 1, cause: item.cause, minutes: item.minutes, at, detail: "the worker changed nothing" })),
  tasks: [], receipts: new Set(), escalated, ownerSearch, nowMs: now,
});

test("W1-T13399 criterion 1: hand fixes are observed while the next actionable cause gets the pass", () => {
  const hand = price("hand_fix", "src/worker.ts", 100);
  for (const ownerSearch of [search, { filesContaining: () => [], fileExists: () => false }]) {
    const out = walk([hand, price("check", "ci-log:gate", 50)], new Set(), ownerSearch);
    assert.equal(out.ladder[0]?.state, "observed");
    assert.equal(out.next?.origin, "ci-friction:check:ci-log:gate");
    assert.equal(out.next?.decision.kind, ownerSearch === search ? "draft" : "escalate");
  }
  assert.deepEqual(walk([hand], new Set(["ci-friction:hand_fix:src/worker.ts"])), {
    next: undefined,
    ladder: [{ cause: "hand_fix:src/worker.ts", minutes: 100, state: "observed" }],
  });
});

test("W1-T13399 criterion 2: the production inventory puts every hand-fixed file, PR and price in one scorecard list", (t) => {
  const root = ownedFixtureDir(t, "hand-fix-scorecard").dir;
  const logs: LedgerRecord[] = [];
  const fixes: CiFrictionHandFix[] = [
    { pr: 9, at, files: ["src/a.ts", "src/b.ts"] },
    { pr: 10, at, files: ["src/a.ts", "src/b.ts"] },
    { pr: 11, at, files: ["src/single.ts"] },
    { pr: 12, at, files: ["src/already-priced.ts"] },
  ];
  const deps: GardenerDeps = { stateDir: root, repoRoot: root, clock: fixedClock(now), seed: 1,
    log: (step, fields) => { logs.push({ step, ...fields }); },
    openWorkspace: () => { throw new Error("no filing needed"); },
  };
  const spec = ciFrictionGardenSpec(deps, {
    ledgerRecords: () => [
      { step: "pr.opened", run_id: "run-12", pr_url: "https://github.com/acme/repo/pull/12", ts: new Date(now - 300_000).toISOString() },
      { step: "fix.base_refreshed", run_id: "run-12", matching_base_files: ["src/worker.ts"], ts: at },
    ],
    handFixes: () => ({ state: "observed", fixes }),
    planState: () => ({ tasks: [] }), ownerSearch: search, mintTaskId: () => "W1-T1",
  });
  const inventory = spec.inventory();
  const scorecard = spec.scorecard(inventory, { actions: [], acting: [] });
  assert.deepEqual(scorecard.hand_fix_observations, [
    { file: "src/a.ts", prs: [9, 10], minutes: 10 },
    { file: "src/already-priced.ts", prs: [12], minutes: 0 },
    { file: "src/b.ts", prs: [9, 10], minutes: 0 },
    { file: "src/single.ts", prs: [11], minutes: 0 },
  ]);
  assert.equal(inventory.next?.origin, "ci-friction:main_merge:src/worker.ts");
  assert.equal(spec.candidates(inventory, () => 0).some(action => action.origin.includes("hand_fix:")), false);
  assert.equal(logs.some(row => row.step === "ci-friction.remedy_escalated"), false);
  const fingerprint = spec.fingerprint(inventory);
  fixes.push({ pr: 13, at, files: ["src/another-single.ts"] });
  assert.notEqual(spec.fingerprint(spec.inventory()), fingerprint, "new unpriced observations still refresh the scorecard");
  runGarden(spec, deps);
  assert.ok(logs.some(row => row.step === "ci-friction.scorecard" && Array.isArray(row.hand_fix_observations)));
  assert.equal(logs.some(row => row.step === "ci-friction.remedy_escalated"), false, "a completed pass emits no hand-fix escalation");
});

test("W1-T13399 criterion 3: old hand-fix pages release immediately with lookup, a cap and protection for a person's reply", async () => {
  const cap = 5;
  const rows: LedgerRecord[] = [];
  const log = (step: string, fields?: Record<string, unknown>) => { rows.push({ step, ...fields, ts: at }); };
  const records: LedgerRecord[] = Array.from({ length: cap + 2 }, (_, i) => ({
    step: "ci-friction.remedy_escalated", origin: `ci-friction:hand_fix:src/file-${i}.ts`, ts: at,
  }));
  const priced = records.map((_, i) => price("hand_fix", `src/file-${i}.ts`, 100 - i));
  const closed: string[] = [];
  const lookedUp: string[] = [];
  const comments: CiFrictionIssueComment[] = [{ authorLogin: "operator", authorType: "User", authorAssociation: "OWNER", createdAt: at, body: "keep this open" }];
  const issues = {
    findOpen: (key: string) => { lookedUp.push(key); return `https://github.com/acme/repo/issues/${lookedUp.length}`; },
    listComments: (url: string) => url.endsWith("/1") ? comments : [],
    close: (url: string, body: string) => { assert.match(body, /scorecard's hand_fix_observations list/); closed.push(url); },
  };
  const due = releaseCiFrictionEscalations({ records, priced, nowMs: now, log }).due;
  assert.equal(due.length, records.length, "no seven-day wait, even inside the ladder");
  assert.equal(friction.CI_FRICTION_MAX_RELEASES_PER_PASS, cap);
  const released = await closeCiFrictionReleases(due, issues, log);
  assert.equal(lookedUp.length, cap + 1);
  assert.equal(closed.includes("https://github.com/acme/repo/issues/1"), false);
  assert.equal(released.length, cap);
  assert.equal(escalatedCiFrictionOrigins([...records, ...rows]).length, 2);
  const remaining = releaseCiFrictionEscalations({ records: [...records, ...rows], priced, nowMs: now, log }).due;
  assert.deepEqual(await closeCiFrictionReleases(remaining, { ...issues, listComments: () => [] }, log), remaining.map(d => d.cause));
  assert.deepEqual(escalatedCiFrictionOrigins([...records, ...rows]), []);
});

test("W1-T13399 criterion 4: other cause kinds keep their draft, escalation, hold and seven-day release decisions", async () => {
  for (const [kind, name] of [["check", "ci-log:gate"], ["main_merge", "src/worker.ts"],
    ["conflict", "src/worker.ts"], ["fix_refusal", "changed-nothing"]] as const) {
    const item = price(kind, name);
    const key = `${kind}:${name}`;
    const origin = `ci-friction:${key}`;
    const withObservation = walk([price("hand_fix", "src/manual.ts", 100), item]);
    assert.equal(withObservation.ladder[0]?.state, "observed");
    assert.equal(withObservation.next?.decision.kind, kind === "conflict" ? undefined : "draft", key);
    if (kind === "conflict") assert.equal(withObservation.ladder[1]?.state, "reported");
    const missing = walk([item], new Set(), { filesContaining: () => [], fileExists: () => false });
    assert.equal(missing.next?.decision.kind, kind === "conflict" ? undefined : "escalate", key);
    assert.equal(walk([item], new Set([origin])).next, undefined, key);
    const records: LedgerRecord[] = [{ step: "ci-friction.remedy_escalated", origin, ts: at }];
    const log = () => {};
    assert.equal(releaseCiFrictionEscalations({ records, priced: [item], nowMs: now, log }).outcomes[0]?.decision, "inside");
    assert.equal(releaseCiFrictionEscalations({ records, priced: [], nowMs: now, log }).outcomes[0]?.decision, "streak-started");
    records.push({ step: "ci-friction.remedy_below_ladder", cause: key, ts: at });
    assert.equal(releaseCiFrictionEscalations({ records, priced: [], nowMs: now + CI_FRICTION_RELEASE_AFTER_MS - 1, log }).due.length, 0);
    const { due } = releaseCiFrictionEscalations({ records, priced: [], nowMs: now + CI_FRICTION_RELEASE_AFTER_MS, log });
    assert.deepEqual(await closeCiFrictionReleases(due, { listComments: () => [], close: () => {} }, log), [key]);
  }
});
