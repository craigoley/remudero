import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { gateFireRatesPath } from "#src/lib/gate-fire-rate.js";
import { classifyGateRepair, gateGardenSpec, gateRepairCandidates, loadGateProbes, loadGateRepairObservations,
  type GateRepairClass, type GateRepairPair, type GateRepairRule } from "#src/lib/gate-gardener.js";
import { ownedFixtureDir, type FixtureScope } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const file = "src/lib/repair.ts";
const owned = "src/lib/gate.ts";
const rule: GateRepairRule = { gate: "census", recognizer: owned, symbol: "census", ownFiles: [owned], gateRegex: /oldName/g };
const pair: GateRepairPair = { pr: 42, gate: rule.gate, state: "repaired", redSha: "red", greenSha: "green", repairFiles: [file] };
const renamed = "@@ -1 +1 @@\n-oldName();\n+newName();";
const diff = `diff --git a/${file} b/${file}\n${renamed}`;
const retained = "newName();\nfunction otherScope(oldName: () => void) { oldName(); }\n";
const removed = 'newName();\nconst alias = oldName;\nconst text = "oldName"; // oldName()\n';

test("W1-T19463 criterion 1: a rename whose old name still appears in the repaired file is genuine, not a rename-dodge", () => {
  const repairSources = new Map([[file, retained]]);
  assert.equal(classifyGateRepair(pair, diff, rule.ownFiles, rule.gateRegex, repairSources), "genuine");
  const events: string[] = [];
  assert.deepEqual(gateRepairCandidates([{ pair, repairDiff: diff, repairSources }], [rule], [], step => events.push(step)), []);
  assert.deepEqual(events, []);
});

test("W1-T19463 criterion 2: a rename whose old name is gone from the repaired file is still a rename-dodge", async t => {
  const loader = repairLoader([{ filename: file, patch: renamed }], () => contents(removed));
  const [observation] = await loader.read();
  assert.ok(observation);
  assert.equal(observation.repairSources?.get(file), removed);
  assert.equal(classifyGateRepair(observation.pair, observation.repairDiff, rule.ownFiles, rule.gateRegex, observation.repairSources), "rename-dodge");

  const spec = await repairInventory(t, loader);
  const inventory = await spec.inventory();
  assert.deepEqual(spec.metric?.(inventory, "false-positive"), { trials: 1, successes: 0 });
  assert.deepEqual(inventory.candidates.map(candidate => candidate.edit), [{
    kind: "false-positive", rule, observation, classification: "rename-dodge",
  }]);
});

test("W1-T19463 criterion 3: a diff-only rename with no repaired-tree sources is still a rename-dodge", () => {
  assert.equal(classifyGateRepair(pair, diff, rule.ownFiles, rule.gateRegex), "rename-dodge");
  assert.equal(classifyGateRepair(pair, diff, rule.ownFiles, rule.gateRegex, new Map([[owned, retained]])), "rename-dodge");
  assert.equal(classifyGateRepair(pair, diff, rule.ownFiles, rule.gateRegex, new Map([[file, retained]])), "genuine");
});

test("token-dodge, baseline-only, off-subject and genuine classifications are preserved", () => {
  const token = '-const name = "oldName";\n+const name = ["old", "Name"].join("");';
  const tokenHunk = `@@ -5 +5 @@\n${token}`;
  const repairs: Array<[GateRepairPair, string, GateRepairClass]> = [
    [pair, token, "token-dodge"],
    [pair, `${diff}\n${tokenHunk}`, "token-dodge"],
    [{ ...pair, repairFiles: [owned] }, diff, "baseline-only"],
    [{ ...pair, triggered: false }, diff, "off-subject"],
    [pair, `${diff}\n@@ -5 +5 @@\n-fn(oldName);\n+unrelated();`, "genuine"],
  ];
  for (const [repair, patch, expected] of repairs) {
    assert.equal(classifyGateRepair(repair, patch, rule.ownFiles, rule.gateRegex), expected);
    assert.equal(classifyGateRepair(repair, patch, rule.ownFiles, rule.gateRegex, new Map([[file, retained]])), expected);
  }
});

function contents(source: string) {
  return { encoding: "base64", content: Buffer.from(source).toString("base64") };
}

function repairLoader(files: readonly { filename: string; patch: string }[], readContents: (args: string[]) => unknown) {
  const contentReads: string[] = [], events: string[] = [];
  const ghJson = async (args: string[]): Promise<unknown> => {
    const path = args[1] ?? "";
    if (args[0] === "repo") return { nameWithOwner: "o/r" };
    if (args[0] === "pr" && args[1] === "list") return [];
    if (path.includes("/pulls?")) return [{ number: pair.pr, base: { sha: "base" } }];
    if (path.includes(`/pulls/${pair.pr}/commits?`)) return [{ sha: pair.redSha }, { sha: pair.greenSha }];
    if (path.endsWith("/check-runs?per_page=100")) return { check_runs: [{ id: 7, name: rule.gate, status: "completed",
      conclusion: path.includes(`/commits/${pair.redSha}/`) ? "failure" : "success" }] };
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.endsWith(`/compare/${pair.redSha}...${pair.greenSha}`)) return { files };
    if (path.endsWith(`/compare/base...${pair.redSha}`)) return { merge_base_commit: { sha: "base" }, files: [] };
    if (path.includes("/contents/")) {
      contentReads.push(path);
      return readContents(args);
    }
    assert.fail(`unexpected GitHub read: ${args.join(" ")}`);
  };
  const ghText = async (args: string[]) => assert.fail(`unexpected GitHub text read: ${args.join(" ")}`);
  return { contentReads, events, ghJson, ghText,
    read: () => loadGateRepairObservations([rule], { ghJson, ghText }, step => events.push(step)) };
}

async function repairInventory(t: FixtureScope, loader: ReturnType<typeof repairLoader>) {
  const { dir } = ownedFixtureDir(t, "gate-rename-dodge");
  for (const folder of [".github/workflows", "scripts", "learnings"]) mkdirSync(join(dir, folder), { recursive: true });
  for (const path of ["scripts/source-size-baseline.json", "scripts/learnings-budget-baseline.json"]) writeFileSync(join(dir, path), "{}\n");
  writeFileSync(join(dir, ".github/workflows/ci-gate.yml"), "jobs:\n  ci-gate:\n    env:\n      REQUIRED: '[]'\n      ADVISORY: '[]'\n");
  for (const kind of ["defuse", "compress", "headroom"]) writeFileSync(join(dir, `GATE_OFF-${kind}`), "");
  writeFileSync(gateFireRatesPath(dir), JSON.stringify({ gates: [{ repaired: 1 }] }));
  const spec = gateGardenSpec({ repoRoot: dir, stateDir: dir, log: step => loader.events.push(step),
    openWorkspace: () => assert.fail("inventory must not open a workspace") }, await loadGateProbes(REPO_ROOT), {
    repairRules: [rule], ghJson: loader.ghJson, ghText: loader.ghText,
  });
  assert.ok(spec.inventoryAsync);
  return { inventory: spec.inventoryAsync, metric: spec.metric };
}

test("W1-T19463 criterion 5: the loader reads the green-sha contents of a non-owned file with a gated removed line", async t => {
  const repairedFile = "src/lib/repair example.ts";
  const repairedSource = `${retained}\n\nnewName(1);\n`;
  const loader = repairLoader([
    { filename: owned, patch: renamed },
    { filename: "src/lib/unrelated.ts", patch: "@@ -1 +1 @@\n-other();\n+oldName();" },
    { filename: repairedFile, patch: `${renamed}\n@@ -5 +5 @@\n-oldName(1);\n+newName(1);` },
  ], () => contents(repairedSource));
  const observations = await loader.read();
  assert.deepEqual(loader.contentReads, [`repos/o/r/contents/src/lib/repair%20example.ts?ref=${pair.greenSha}`]);
  assert.deepEqual(observations.map(observation => observation.repairSources), [new Map([[repairedFile, repairedSource]])]);

  const spec = await repairInventory(t, loader);
  const inventory = await spec.inventory();
  assert.deepEqual(spec.metric?.(inventory, "false-positive"), { trials: 1, successes: 1 });
  assert.deepEqual(inventory.candidates, []);
  assert.deepEqual(loader.events, []);
});

test("W1-T19463 criterion 6: a pair whose only repaired file is the gate's own reads no repaired-tree contents", async () => {
  const loader = repairLoader([{ filename: owned, patch: renamed }], () => assert.fail("owned file read"));
  const [observation] = await loader.read();
  assert.ok(observation);
  assert.deepEqual(loader.contentReads, []);
  assert.deepEqual(observation.repairSources, new Map());
  assert.equal(classifyGateRepair(observation.pair, observation.repairDiff, rule.ownFiles, rule.gateRegex, observation.repairSources), "baseline-only");
});

test("W1-T19463 criterion 7: an unreadable repaired-tree file rejects the pass instead of classifying the pair", async t => {
  const plainFailure = new Error("gh: upstream object Not Found (HTTP 502)");
  const stderr = "gh: Upstream object Not Found (HTTP 404)\nGateway unavailable (HTTP 502)\n";
  const responseFailure = Object.assign(new Error(stderr), { stderr, stdout: "HTTP/2.0 502 Bad Gateway\r\n\r\n{}" });
  const networkDiagnostic = "gh: in-process read failed to reach GitHub: proxy target not found (HTTP 404)\n";
  const noResponse = Object.assign(new Error(networkDiagnostic), { stderr: networkDiagnostic, stdout: "" });
  const nestedDiagnostic = new Error("connection terminated before headers\ngh: Not Found (HTTP 404)\n");
  for (const failure of [plainFailure, responseFailure, noResponse, nestedDiagnostic]) {
    const loader = repairLoader([{ filename: file, patch: renamed }], () => { throw failure; });
    const spec = await repairInventory(t, loader);
    await assert.rejects(spec.inventory(), error => error === failure);
    assert.deepEqual(loader.contentReads, [`repos/o/r/contents/${file}?ref=${pair.greenSha}`]);
    assert.deepEqual(loader.events, []);
  }
});

test("a green-tree 404 is recorded as an absent file", async () => {
  const loader = repairLoader([{ filename: file, patch: "@@ -1 +0,0 @@\n-oldName();" }], () => {
    const stderr = "gh: Not Found (HTTP 404)\n\nA new release of gh is available\n";
    throw Object.assign(new Error(`Command failed: gh api repos/o/r/contents/${file}?ref=${pair.greenSha}\n${stderr}`), { stderr });
  });
  const [observation] = await loader.read();
  assert.ok(observation);
  assert.deepEqual(observation.repairSources, new Map([[file, null]]));
  assert.equal(classifyGateRepair(observation.pair, observation.repairDiff, rule.ownFiles, rule.gateRegex, observation.repairSources), "genuine");
});

test("the green-tree HTTP response status identifies a missing file with a multiline diagnostic", async () => {
  const loader = repairLoader([{ filename: file, patch: "@@ -1 +0,0 @@\n-oldName();" }], args => {
    const stderr = "gh: Not Found\nThe file is absent at this ref (HTTP 404)\n";
    const stdout = args.includes("-i") ? "HTTP/2.0 404 Not Found\r\n\r\n{}" : "{}";
    throw Object.assign(new Error(stderr), { stderr, stdout });
  });
  const [observation] = await loader.read();
  assert.deepEqual(observation?.repairSources, new Map([[file, null]]));
});
