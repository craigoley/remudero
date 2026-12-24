import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { gateGardenSpec, loadGateProbes } from "#src/lib/gate-gardener.js";
import { runGarden, type GardenCheckout, type GardenLandResult } from "#src/lib/gardener.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const NOW = Date.parse("2026-10-04T00:00:00Z");
const DAY = 86_400_000;
const FILES = ["test/first-fixture.test.ts", "test/second-fixture.test.ts"];
const PR = "https://github.com/acme/remudero/pull/1";
const probes = await loadGateProbes(REPO_ROOT);

/** A garden whose pass defuses two expiring fixtures in one landing; `result` answers that landing from its own paths. */
function garden(result: (paths: string[]) => GardenLandResult) {
  const repo = gitRepo({ kind: "defuse-garden" });
  const put = (path: string, text: string) => {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  const stamp = new Date(NOW - 16 * DAY).toISOString();
  for (const file of FILES) put(file, `const row = {\n  lastActivityAt: "${stamp}",\n  postedAt: "${stamp}",\n};\n`);
  put("scripts/source-size-baseline.json", "{}\n");
  put("scripts/comment-load-baseline.json", "{}\n");
  put("scripts/learnings-budget-baseline.json", '{"measuredChars":0,"measuredActiveEntries":0}\n');
  put(".github/workflows/ci-gate.yml", 'jobs:\n  ci-gate:\n    env:\n      REQUIRED: >-\n        [\n        "ci"\n        ]\n      ADVISORY: >-\n        [\n        "dashboard"\n        ]\n');
  put("plan/tasks.yaml", "[]\n");
  put("test/expiring-fixture-census.test.ts", "export {};\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "seed census fixture");
  mkdirSync(join(repo.dir, "state"));
  for (const c of ["tighten", "refresh", "demote"]) put(`state/GATE_OFF-${c}`, "");
  const landed: string[][] = [];
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  let minted = 0;
  const deps = {
    repoRoot: repo.dir, stateDir: join(repo.dir, "state"), clock: fixedClock(NOW), seed: 1,
    log: (step: string, extra?: Record<string, unknown>) => rows.push({ step, extra }),
    openWorkspace: () => ({
      root: repo.dir, branch: "run-unfiled-1791072000000",
      // The refused result is the awaited port's shape; the wrapper reads it from a sync checkout the same way.
      land: ((opts: { paths: string[] }) => { landed.push(opts.paths); return result(opts.paths); }) as unknown as GardenCheckout["land"],
      dispose: () => {},
    }),
  };
  const sources = {
    thresholdDays: 30,
    mintTaskId: () => `W1-T${6000 + ++minted}`,
    openOrigins: () => [] as string[],
    runSuite: (_file: string, shiftDays: number) => shiftDays < 1,
  };
  const pass = runGarden(gateGardenSpec(deps, probes, sources), deps);
  return { pass, landed, filed: rows.filter((r) => r.step === "gate_garden.defuse_filed") };
}

test("W1-T15256 criterion 1: a partially refused gate-garden landing logs filed rows only for the carried actions", () => {
  const g = garden((paths) => ({ opened: PR, refused: [{ path: paths[1]!, reason: "plan-pr preflight refused this path" }] }));
  assert.equal(g.landed.length, 1);
  assert.equal(g.landed[0]!.length, 2, "the landing drafted both actions' shards");
  assert.equal(g.filed.length, 1, "only the carried action is logged filed, never the refused one");
  const text = JSON.stringify(g.filed[0]!.extra);
  const carriedFile = FILES.find((f) => g.landed[0]![0]!.includes(f.replace(/^test\//, "").replace(/\.test\.ts$/, "")));
  assert.ok(carriedFile && text.includes(carriedFile), `the filed row names the carried action's fixture: ${text}`);
});

test("W1-T15256 criterion 2: a fully landed gate-garden landing logs one filed row per action", () => {
  const g = garden(() => PR);
  assert.equal(g.landed[0]!.length, 2);
  assert.equal(g.filed.length, 2);
  assert.equal(new Set(g.filed.map((r) => JSON.stringify(r.extra))).size, 2, "each row names its own action");
});
