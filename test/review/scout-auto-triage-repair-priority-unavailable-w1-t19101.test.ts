import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  DEPENDABOT_REPAIR_SNAPSHOT_MAX_AGE_MS,
  DEPENDABOT_STUCK_PR_AGE_MS,
  prioritizeDepReviewRepairs,
  reconcileDependabotOwnRed,
  type DepReviewRepairSnapshot,
} from "#src/lib/dep-review.js";

const NOW = Date.parse("2026-12-27T11:00:00Z");
const HEAD = "a".repeat(40);
const CANDIDATES = ["older-incident", "repair-b", "newer-incident", "repair-a"];
type Event = { step: string; extra: Record<string, unknown> };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-dep-priority-outcome-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "dep-review-holds", "craigoley", "remudero");
  mkdirSync(dir, { recursive: true });
  const prs: DepReviewRepairSnapshot["prs"][number][] = [];
  for (const [prNumber, dependency, id, hours] of [
    [42, "sdk-a", "repair-a", 2],
    [43, "sdk-b", "repair-b", 3],
    [44, "sdk-a", "repair-a", 4],
  ] as const) {
    const reconcile = () => reconcileDependabotOwnRed({
      statePath: join(dir, `PR${prNumber}.json`), owner: "craigoley", repo: "remudero",
      prNumber, prUrl: `https://github.com/craigoley/remudero/pull/${prNumber}`, headSha: HEAD,
      title: `build(deps): bump ${dependency} from 1.0.0 to 1.0.1`, body: "",
      result: { decision: "hold", semverLevel: "patch", pinOnly: false, offendingFiles: [],
        redChecks: ["ci"], migrationBumps: [], reason: "required check is red" },
      signal: "main-passes", nowMs: NOW, capture: () => ({ id }), log: () => {},
    });
    assert.equal(reconcile(), "observed");
    assert.equal(reconcile(), prNumber === 44 ? "folded" : "captured");
    prs.push({ prNumber, headSha: HEAD, headRefName: `dependabot/npm_and_yarn/${dependency}`,
      checksState: "red", createdAt: new Date(NOW - hours * DEPENDABOT_STUCK_PR_AGE_MS).toISOString() });
  }
  const snapshot: DepReviewRepairSnapshot = { owner: "craigoley", repo: "remudero", asOfMs: NOW, prs };
  return { root, dir, snapshot };
}

test("W1-T19101 criterion 1: a pass with nothing to rank writes the ordinary step with its reason", async t => {
  const f = fixture(t);
  await t.test("no-aged-red-dependency", async () => {
    for (const prs of [[],
      f.snapshot.prs.map(pr => ({ ...pr, checksState: "green" as const })),
      f.snapshot.prs.map(pr => ({ ...pr, createdAt: new Date(NOW - DEPENDABOT_STUCK_PR_AGE_MS + 1).toISOString() })),
      f.snapshot.prs.map(pr => ({ ...pr, headRefName: "run-unfiled-1" })),
    ]) {
      const events: Event[] = [];
      assert.deepEqual(await prioritizeDepReviewRepairs(CANDIDATES, f.root, { ...f.snapshot, prs }, NOW,
        (step, extra) => events.push({ step, extra })), CANDIDATES);
      assert.deepEqual(events, [{ step: "auto_triage.repair_priority", extra: {
        feedback_ids: [], reasonCode: "no-aged-red-dependency", candidate_count: CANDIDATES.length,
        snapshot_as_of_ms: NOW, open_pr_count: prs.length,
      } }]);
    }
  });
  await t.test("no-matching-repair-binding", async () => {
    for (const candidates of [["older-incident"], []]) {
      const events: Event[] = [];
      assert.deepEqual(await prioritizeDepReviewRepairs(candidates, f.root, f.snapshot, NOW,
        (step, extra) => events.push({ step, extra })), candidates);
      assert.deepEqual(events, [{ step: "auto_triage.repair_priority", extra: {
        feedback_ids: [], reasonCode: "no-matching-repair-binding", candidate_count: candidates.length,
        snapshot_as_of_ms: NOW, aged_red_pr_numbers: [42, 43, 44],
      } }]);
    }
  });
});

test("W1-T19101 criterion 2: evidence that cannot be read is still recorded as unavailable", async t => {
  const f = fixture(t);
  for (const [snapshot, now, reasonCode] of [
    [undefined, NOW, "snapshot-missing"],
    [{ ...f.snapshot, asOfMs: Number.NaN }, NOW, "clock-unreadable"],
    [f.snapshot, Number.NaN, "clock-unreadable"],
    [{ ...f.snapshot, asOfMs: NOW + 1 }, NOW, "snapshot-future"],
    [{ ...f.snapshot, asOfMs: NOW - DEPENDABOT_REPAIR_SNAPSHOT_MAX_AGE_MS - 1 }, NOW, "snapshot-stale"],
    [{ ...f.snapshot, owner: "../other" }, NOW, "repository-unreadable"],
    [{ ...f.snapshot, repo: "../other" }, NOW, "repository-unreadable"],
  ] as const) {
    const events: Event[] = [];
    assert.deepEqual(await prioritizeDepReviewRepairs(CANDIDATES, f.root, snapshot, now,
      (step, extra) => events.push({ step, extra })), CANDIDATES);
    assert.deepEqual(events.map(e => [e.step, e.extra.reasonCode, e.extra.candidate_count]),
      [["auto_triage.repair_priority_unavailable", reasonCode, CANDIDATES.length]]);
  }
  for (const file of ["own-red-proposals.json", "PR42.json"]) {
    for (const contents of file === "PR42.json" ? [undefined, "{broken"] : [undefined, "{broken", "null"]) {
      await t.test(`${file}: ${contents ?? "missing"}`, async sub => {
        const broken = fixture(sub);
        const path = join(broken.dir, file);
        if (contents === undefined) rmSync(path);
        else writeFileSync(path, contents);
        const events: Event[] = [];
        assert.deepEqual(await prioritizeDepReviewRepairs(CANDIDATES, broken.root, broken.snapshot, NOW,
          (step, extra) => events.push({ step, extra })), CANDIDATES);
        assert.deepEqual(events.map(e => [e.step, e.extra.reasonCode, e.extra.candidate_count]),
          [["auto_triage.repair_priority_unavailable", "binding-unreadable", CANDIDATES.length]]);
        assert.equal(typeof events[0].extra.reason, "string");
        assert.ok(events[0].extra.reason);
      });
    }
  }
});

test("W1-T19101 criterion 3: the queue order is unchanged in every case", async t => {
  const f = fixture(t);
  const ranked = ["repair-a", "repair-b", "older-incident", "newer-incident"];
  const tied = { ...f.snapshot, prs: f.snapshot.prs.map(pr => ({ ...pr, createdAt: f.snapshot.prs[0].createdAt })) };
  for (const [candidates, snapshot, expected] of [
    [CANDIDATES, f.snapshot, ranked],
    [CANDIDATES, tied, ["repair-b", "repair-a", "older-incident", "newer-incident"]],
    [[...CANDIDATES, "repair-b"], f.snapshot, ["repair-a", "repair-b", "repair-b", "older-incident", "newer-incident"]],
    [CANDIDATES, { ...f.snapshot, prs: [] }, CANDIDATES],
    [["older-incident"], f.snapshot, ["older-incident"]],
    [[], f.snapshot, []],
    [CANDIDATES, undefined, CANDIDATES],
    [CANDIDATES, { ...f.snapshot, asOfMs: NOW - DEPENDABOT_REPAIR_SNAPSHOT_MAX_AGE_MS - 1 }, CANDIDATES],
    [CANDIDATES, { ...f.snapshot, prs: f.snapshot.prs.map(pr => ({ ...pr, headSha: "b".repeat(40) })) }, CANDIDATES],
  ] as const) {
    const original = [...candidates];
    assert.deepEqual(await prioritizeDepReviewRepairs(candidates, f.root, snapshot, NOW), expected);
    assert.deepEqual(await prioritizeDepReviewRepairs(candidates, f.root, snapshot, NOW,
      () => { throw new Error("telemetry unavailable"); }), expected);
    assert.deepEqual(candidates, original);
  }
  writeFileSync(join(f.dir, "own-red-proposals.json"), "{broken");
  assert.deepEqual(await prioritizeDepReviewRepairs(CANDIDATES, f.root, f.snapshot, NOW), CANDIDATES);
});
