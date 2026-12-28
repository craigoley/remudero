import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { commentCompressionCandidates, gateGardenSpec, headroomCandidates, loadGateProbes, type GateGardenAction } from "#src/lib/gate-gardener.js";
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

async function partialFiling(t: TestContext, kind: "false-positive" | "compress" | "headroom") {
  const repo = gitRepo({ scope: t, kind: "partial-gate-filing" });
  const put = (path: string, text: string) => {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  put("plan/tasks.yaml", "[]\n");
  put(".github/workflows/ci-gate.yml", "jobs:\n  ci-gate:\n    env:\n      REQUIRED: '[]'\n      ADVISORY: '[]'\n");
  put("scripts/source-size-baseline.json", "{}\n");
  put("scripts/learnings-budget-baseline.json", '{"measuredChars":0,"measuredActiveEntries":0}\n');
  put("scripts/fixture-copy-baseline.json", '{\n  "gitInitSites": 1,\n  "ledgerHelperNames": 1\n}\n');
  for (const [index, file] of ["src/first.ts", "src/second.ts"].entries()) {
    put(file, "// measured comment\n".repeat(900 - index * 100) + "export const value = 1;\n");
  }
  put("test/copies.test.ts", "export {};\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "seed filing subjects");
  put("scripts/fixture-copy-baseline.json", '{\n  "gitInitSites": 2,\n  "ledgerHelperNames": 2\n}\n');
  put("test/copies.test.ts", "export const copied = true;\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "raise two measured rows");
  put("state/GATE_OFF-defuse", "");
  put("state/GATE_OFF-compress", "");
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const deps = {
    repoRoot: repo.dir, stateDir: join(repo.dir, "state"),
    // The commit's own time: git keeps the real clock when the clock sweep moves this process's.
    clock: fixedClock(Date.parse(repo.git("log", "-1", "--format=%cI"))),
    log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, extra }); },
    openWorkspace: () => { throw new Error("the filing test supplies its checkout"); },
  };
  let minted = 0;
  const sources = {
    openOrigins: () => [] as string[], mintTaskId: () => `W1-T${7000 + ++minted}`,
    // False-positive drafts are currently unjudged verify:human records. Isolate the filing
    // callback with its admission seam; the other kinds keep the real admission checks.
    ...(kind === "false-positive" ? { admissionViolations: () => [] } : {}),
    repairRules: ["first", "second"].map(gate => ({ gate, recognizer: `src/${gate}.ts`, symbol: "recognize",
      ownFiles: ["scripts/fixture-copy-baseline.json"], gateRegex: /tree-walk/ })),
    repairObservations: () => ["first", "second"].map(gate => ({
      pair: { pr: 1, gate, redSha: "red", greenSha: "green", state: "repaired" as const, repairFiles: ["test/copies.test.ts"] },
      repairDiff: '-const token = "tree-walk";\n+const token = ["tree", "walk"].join("-");',
    })),
  };
  const spec = gateGardenSpec(deps, probes, sources);
  let actions: GateGardenAction[];
  if (kind === "false-positive") {
    actions = spec.inventory().candidates.filter(action => action.class === kind);
  } else {
    // These producers nominate one finding per inventory. Collect two real nominations to exercise
    // the spec's batch filing port, without changing the production inventory's selection policy.
    const candidates = (held: string[]) => kind === "compress"
      ? commentCompressionCandidates(deps, probes, { ...sources, openOrigins: () => held })
      : headroomCandidates(deps, probes, { ...sources, openOrigins: () => held });
    const first = await candidates([]);
    assert.equal(first.length, 1);
    actions = [...first, ...await candidates([first[0]!.target])];
  }
  assert.equal(actions.length, 2, "two distinct actions reach the filing port");
  assert.notEqual(actions[0]!.target, actions[1]!.target);
  const plan = { acting: [kind], actions };
  // Refuse each position in turn: filtering must follow the shard/action association, not order.
  for (const refusedIndex of [0, 1]) {
    const checkout = {
      root: repo.dir, branch: "run-unfiled-1791072000000",
      land: ((opts: { paths: string[] }) => ({ opened: PR,
        refused: [{ path: opts.paths[refusedIndex]!, reason: "plan-pr preflight refused this path" }],
      })) as unknown as GardenCheckout["land"],
      dispose: () => {},
    };
    const ids = await spec.prepare!(checkout, plan, true);
    const draft = spec.apply(checkout, plan, {}, ids)!;
    assert.equal(draft.paths.length, 2);
    assert.equal(spec.landingRefusal!(repo.dir, draft.paths), undefined, "both shards pass admission");
    const start = rows.length;
    assert.equal(await checkout.land(draft), PR);
    const carried = actions[1 - refusedIndex]!;
    const filed = rows.slice(start).filter(row => row.step === ({
      "false-positive": "gate.false_positive_filed",
      compress: "gate_garden.comment_compression_filed",
      headroom: "gate_garden.headroom_filed",
    })[kind]);
    assert.equal(filed.length, 1, "the refused action files no row and its carried sibling still files");
    if (carried.edit.kind === "false-positive") {
      assert.deepEqual(filed[0]!.extra, { gate: carried.edit.rule.gate, recognizer: carried.file, classification: carried.edit.classification });
    } else if (carried.edit.kind === "compress") {
      assert.deepEqual(filed[0]!.extra, { file: carried.file, observed_comments: carried.edit.finding.comments, priority: 1, origin: carried.target });
    } else {
      assert.equal(carried.edit.kind, "headroom");
      assert.deepEqual(filed[0]!.extra, { origin: carried.target, measured: carried.edit.finding.measured,
        limit: carried.edit.finding.limit, commit: carried.edit.finding.raised!.commit });
    }
  }
}

test("W1-T18709 criterion 1: a partially refused landing of a false-positive action files no row for the refused action", async t => {
  await partialFiling(t, "false-positive");
});

test("W1-T18709 criterion 2: a partially refused landing of a compress action files no row for the refused action", async t => {
  await partialFiling(t, "compress");
});

test("W1-T18709 criterion 3: a partially refused landing of a headroom action files no row for the refused action", async t => {
  await partialFiling(t, "headroom");
});
