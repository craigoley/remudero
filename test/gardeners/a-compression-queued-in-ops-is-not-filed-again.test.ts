import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { commentCompressionCandidates, gateGardenSpec, loadGateProbes, type GateDefuseSources } from "#src/lib/gate-gardener.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const probes = await loadGateProbes(REPO_ROOT);
const comments = (n: number): string => "// operative comment\n".repeat(n) + "export const unchanged = 1;\n";
const LARGEST = "comment-compression:src/subject.ts";
const NEXT = "comment-compression:src/second.ts";

function harness(t: TestContext) {
  const repo = gitRepo({ scope: t });
  for (const dir of ["src", "plan", "state", "scripts", "learnings", ".github/workflows"]) mkdirSync(join(repo.dir, dir), { recursive: true });
  writeFileSync(join(repo.dir, ".github/workflows/ci-gate.yml"), "jobs:\n  ci-gate:\n    env:\n      REQUIRED: '[]'\n      ADVISORY: '[]'\n");
  writeFileSync(join(repo.dir, "scripts/source-size-baseline.json"), "{}\n");
  writeFileSync(join(repo.dir, "scripts/learnings-budget-baseline.json"), '{"measuredChars":0,"measuredActiveEntries":0,"capChars":42000}\n');
  writeFileSync(join(repo.dir, "plan/tasks.yaml"), "[]\n");
  writeFileSync(join(repo.dir, "src/subject.ts"), comments(900));
  writeFileSync(join(repo.dir, "src/second.ts"), comments(500));
  repo.git("add", ".");
  repo.git("commit", "-qm", "measured subjects");
  const deps = { repoRoot: repo.dir, stateDir: join(repo.dir, "state"), log: () => {},
    openWorkspace: () => { throw new Error("unused workspace port"); } } satisfies GardenerDeps;
  const nominated = (sources: GateDefuseSources): string[] =>
    commentCompressionCandidates(deps, probes, { openOrigins: () => [], ...sources }).map((action) => action.target);
  return { deps, nominated };
}

const catalog = (...tasks: Array<Record<string, unknown>>): OpsCatalogSnapshot =>
  ({ outcome: "ok", plan: { tasks: tasks.map((task, i) => ({ id: `W1-T${8001 + i}`, title: "Fold the notes", origin: LARGEST, ...task })), byId: new Map() } }) as unknown as OpsCatalogSnapshot;

test("W1-T17968: a compression queued in the ops catalog holds its file, and the next largest file is nominated", (t) => {
  const h = harness(t);
  assert.deepEqual(h.nominated({}), [LARGEST], "with no plan destination the public plan decides alone");
  assert.deepEqual(h.nominated({ opsSnapshot: catalog({ status: "queued" }) }), [NEXT]);
  // As the plan gardener leaves them: one copy queued, the later copies withdrawn.
  assert.deepEqual(h.nominated({ opsSnapshot: catalog({ status: "queued" }, { status: "blocked", retirement: "withdrawn" }) }), [NEXT]);
});

test("W1-T17968: a merged or withdrawn compression in the ops catalog does not hold its file", (t) => {
  const h = harness(t);
  // The queued record for the other file shows that this catalog is read at all.
  const other = { status: "queued", origin: NEXT };
  assert.deepEqual(h.nominated({ opsSnapshot: catalog({ status: "merged" }, other) }), [LARGEST]);
  assert.deepEqual(h.nominated({ opsSnapshot: catalog({ status: "blocked", retirement: "withdrawn" }, other) }), [LARGEST]);
  assert.deepEqual(h.nominated({ opsSnapshot: catalog({ status: "queued" }, other) }), []);
});

test("W1-T17968: no compression is nominated while the ops catalog cannot be read", async (t) => {
  const h = harness(t);
  assert.deepEqual(h.nominated({ opsSnapshot: { outcome: "unreadable" } as unknown as OpsCatalogSnapshot }), []);
  // The garden's own pass: with no destination it needs the open pull requests, which this repository has no remote to read.
  const pass = () => gateGardenSpec(h.deps, probes, { mintTaskId: () => "W1-T999901" }).inventoryAsync!();
  await assert.rejects(pass(), /remote|origin/);
  // Over a destination file it cannot parse, it nominates nothing and asks for nothing.
  writeFileSync(join(h.deps.stateDir, "plan-destination.json"), "not JSON");
  assert.deepEqual((await pass()).candidates.filter((action) => action.class === "compress"), []);
});
