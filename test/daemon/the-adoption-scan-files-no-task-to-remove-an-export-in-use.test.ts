import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { adoptionLatestRecord, adoptionProposalId, mintAdoptionProposals, runMeasurementCadenceReport } from "#src/lib/measurement-cadence.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const LIB = "src/lib/target.ts";
const EXPORTS = "export function used(): number { return 1; }\nexport function unused(): number { return 2; }\n";
// Named here, so that this file's own text holds no location-relative import (W1-T9864).
const TARGET = JSON.stringify("./lib/target.js"), SIBLING = JSON.stringify("./target.js"), LOADED = JSON.stringify("./lib/loaded.js");
const CLI = { "src/run-task.ts": "export {};\n" };

/** The adoption report over a checkout of `files`: each reported export with where it is used, and the report itself. */
function scan(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}adoption-in-use-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries({ ...CLI, [LIB]: EXPORTS, ...files })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const report = runMeasurementCadenceReport({ stateDir: join(root, "state"), cwd: root, checkoutDir: root, escalate: false,
    gitLog: () => ({ dump: "", ref: "fixture" }), shipDateFor: () => "2026-01-01T00:00:00Z" }).adoptionReport!;
  const symbols = report.findings.filter((finding) => finding.shape === "symbol-no-caller");
  return { root, report, symbols, reach: Object.fromEntries(symbols.map((finding) => [finding.mechanism, finding.reach])) };
}

test("an export that only a script calls is not reported as uncalled", (t) => {
  // OBSERVED 2026-12-30: 100 exports that scripts import were reported, `parseCasePrSnapshot` among them.
  for (const from of ["../src/lib/target.ts", "#src/lib/target.js"])
    assert.deepEqual(scan(t, { "scripts/gate.mjs": `import { used } from "${from}";\nused();\n` }).reach, { unused: "none" }, from);
});

test("an export that only another process's own entry module calls is not reported as uncalled", (t) => {
  for (const [entry, from] of [["src/lib/supervisor-main.ts", "./target.js"], ["src/reader-child.ts", "./lib/target.js"]]) {
    assert.deepEqual(scan(t, { [entry]: `import { used } from "${from}";\nused();\n` }).reach, { unused: "none" }, entry);
  }
});

test("an export reached through an import made while running is not reported as uncalled", (t) => {
  assert.deepEqual(scan(t, { "src/run-task.ts": `const { used: renamed } = await import(${TARGET});\nrenamed();\n` }).reach, { unused: "none" });
  const loaded = { "src/lib/loaded.ts": `import { used } from ${SIBLING};\nused();\n` };
  for (const line of [`await import(${LOADED});`, `void import(${LOADED}).then((m) => m);`, 'new Worker(new URL("./lib/loaded.ts", import.meta.url));'])
    assert.deepEqual(scan(t, { ...loaded, "src/run-task.ts": `${line}\n` }).reach, { unused: "none" }, line);
});

test("a module named only in a type stays unreachable", (t) => {
  const loaded = { "src/lib/loaded.ts": `import { used } from ${SIBLING};\nexport type Options = number;\nused();\n` };
  assert.deepEqual(scan(t, { ...loaded, "src/run-task.ts": `export let options: import(${LOADED}).Options;\n` }).reach, { used: "none", unused: "none" });
});

test("no task is filed to remove an export that running code takes as a value", (t) => {
  const { root, report, symbols, reach } = scan(t, { "src/run-task.ts": `import { used } from ${TARGET};\nstart({ arm: used });\n` });
  assert.deepEqual(reach, { used: "held", unused: "none" }, "the report still says that nothing calls it by name");
  const id = (name: string) => adoptionProposalId(symbols.find((finding) => finding.mechanism === name)!);
  const minted = mintAdoptionProposals(symbols, join(root, "proposals.json"));
  assert.deepEqual(minted.mintedProposalIds, [id("unused")]);
  assert.deepEqual(minted.excludedMechanisms, []);
  const latest = adoptionLatestRecord({ ...report, findings: symbols }, "2026-01-02T00:00:00Z", true)!;
  assert.deepEqual(latest.proposalIds, [id("unused")], "an open proposal about the held export retires");
});

test("an import with no use after it holds nothing", (t) => {
  assert.deepEqual(scan(t, { "src/run-task.ts": `import { used } from ${TARGET};\nexport {};\n` }).reach, { used: "none", unused: "none" });
});
