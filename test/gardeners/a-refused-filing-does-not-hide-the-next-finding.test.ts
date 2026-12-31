/**
 * W1-T20379: a refused filing does not hide the next finding.
 *
 * OBSERVED 2026-12-31: the plan-PR preflight refused one fix-lane filing at 02:58Z. W1-T19932 stops a refused finding from
 * reserving a new id on every pass, but the fix lane, flow and CI friction gardeners offer one finding a pass, the costliest. So
 * all five passes of the next eleven hours dropped that one and filed nothing, with about 60 other causes waiting for a draft.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ciFrictionLadder } from "#src/lib/ci-friction-gardener.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { fixLaneGardenSpec } from "#src/lib/fix-lane-gardener.js";
import { GARDEN_REFUSAL_RETRY_MS, gardenStatePath, readGardenState, runGardenAsync, type GardenerDeps } from "#src/lib/gardener.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 29);
const OWNER = "src/lib/ledger-union.ts";
const COSTLY = "census-rename-dodge: readOne → readOneAsync leaves an unchanged reader";
const CHEAPER = "census-rename-dodge: hostGit → hostGitAsync leaves an unchanged reader";
const originOf = (cause: string) => `fix-lane:commit-refused:${cause}`;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t20379-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  let now = NOW;
  let refuse = true;
  const minted: string[] = [];
  const released: string[] = [];
  const rows: Record<string, unknown>[] = [];
  const deps: GardenerDeps = {
    stateDir, repoRoot: root, seed: 1, clock: clockFromMillisFn(() => now), log: (step, fields) => rows.push({ step, ...fields }), mergedPlanLint: () => undefined,
    openWorkspace: async () => {
      const checkout = mkdtempSync(join(root, "checkout-"));
      return {
        root: checkout, branch: "fix-lane-garden-fixture", dispose: async () => rmSync(checkout, { recursive: true, force: true }),
        land: async ({ paths }) => {
          const path = paths[0]!;
          assert.ok(existsSync(join(checkout, path)));
          rmSync(join(checkout, path));
          return refuse ? { refused: [{ path, task_ids: [minted.at(-1)!], reason: "the plan-PR preflight refused it" }] } : `https://github.com/fixture/public/pull/${minted.length}`;
        },
      };
    },
    prState: () => "merged",
  };
  const failure = (cause: string, pr: number, hours: number) => ({ step: "fix.commit_refused", ts: new Date(now - hours * HOUR).toISOString(), pr_number: pr, reason: cause });
  const spec = fixLaneGardenSpec(deps, {
    owner: "fixture", repo: "public",
    mintTaskId: () => { minted.push(`W1-T${90001 + minted.length}`); return minted.at(-1)!; },
    ledgerRecords: () => [...[20, 9, 7, 1].map((h, i) => failure(COSTLY, i + 1, h)), ...[6, 5, 1].map((h, i) => failure(CHEAPER, i + 11, h))],
    planState: () => ({ tasks: [] }), prOutcomes: () => new Map(), interventions: () => ({ ok: true, interventions: [] }),
    ownerSearch: { filesContaining: () => [{ file: OWNER, hits: 1 }], fileExists: (path) => path === OWNER },
  });
  return {
    minted, released, rows, refuseNoMore: () => { refuse = false; },
    pass: async (afterMs = HOUR) => {
      now += afterMs;
      const result = await runGardenAsync({ ...spec, cheapFingerprint: () => String(now) }, deps);
      return result.plan?.actions.map((a) => (a as { origin?: string }).origin) ?? [];
    },
    ladder: () => (rows.filter((r) => r.step === "fix-lane.scorecard").at(-1)!.ladder as { cause: string; state: string; reason?: string }[]),
    refused: () => readGardenState(gardenStatePath(stateDir, spec.name), spec.classes).refusedActions ?? {},
  };
}

test("W1-T20379 criterion 1: after a refused filing the fix lane files its next cause, and the refused one keeps its record and reserves nothing", async (t) => {
  const g = fixture(t);
  assert.deepEqual(await g.pass(), [originOf(COSTLY)]);
  g.refuseNoMore();
  assert.deepEqual(await g.pass(), [originOf(CHEAPER)], "the next cause is filed on the next pass");
  assert.equal(g.minted.length, 2);
  assert.deepEqual(Object.keys(g.refused()), [originOf(COSTLY)], "a cause that is set aside is still in the inventory");
  const line = g.ladder().find((l) => l.state === "refused")!;
  assert.match(line.reason!, /^its filing was refused at 2026-12-29T01:00:00/);
});

test("W1-T20379 criterion 2: a refused finding is tried again after three days, once", async (t) => {
  const g = fixture(t);
  await g.pass();
  await g.pass();
  assert.deepEqual(await g.pass(), [], "both causes were refused, so nothing is filed");
  assert.deepEqual(await g.pass(GARDEN_REFUSAL_RETRY_MS - 3 * HOUR), []);
  assert.deepEqual(await g.pass(HOUR), [originOf(COSTLY)]);
  assert.deepEqual(await g.pass(HOUR), [originOf(CHEAPER)]);
  assert.deepEqual(await g.pass(HOUR), [], "a second refusal holds for another three days");
});

test("W1-T20379 criterion 3: the CI friction ladder goes past a cause whose filing was refused", () => {
  const price = (name: string, minutes: number) => ({ cause: { kind: "check", name }, minutes, prs: [1], rounds: 1 }) as never;
  const walk = (refusedAt?: (origin: string) => string | undefined) => ciFrictionLadder({
    priced: [price("first", 100), price("second", 50)], rounds: [], tasks: [], receipts: new Set(), escalated: new Set(), nowMs: NOW,
    ownerSearch: { filesContaining: () => [{ file: OWNER, hits: 1 }], fileExists: () => true }, ...(refusedAt ? { refusedAt } : {}),
  });
  const first = walk().next!.origin;
  const after = walk((origin) => (origin === first ? "2026-12-31T02:58:49Z" : undefined));
  assert.match(after.next!.origin, /second/);
  assert.deepEqual([after.ladder[0]!.state, after.setAside], ["refused", [first]]);
  assert.equal(walk().setAside, undefined);
});
