import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { shellOut } from "#src/lib/ci-parity.js";
import { defaultPreflightSpawn } from "#src/lib/commit-message.js";
import { readGateSummary, runPreopenGate, type PreopenGateResult } from "#src/lib/preopen-gate.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// The bytes `node --test` and check-proof print on the host when the nested proof hits its limit (recon-LI, 2026-12-22).
const TIMED_OUT = "verdict:    exec_error — spawnSync bwrap ETIMEDOUT";
const printing = (output: string) => `printf '%s\\n' '${output.split("\n").join("' '")}'; exit 1`;
const holds = "true";
const ranOut = printing(`${TIMED_OUT}\n# fail 1`);

/** Runs the real claims check over `assertions` as the gate's step does, and the gate over what that step reported. */
async function gateOver(assertions: string[]): Promise<{ status: number | null; output: string; gate: PreopenGateResult }> {
  const home = mkdtempSync(join(tmpdir(), "rmd-w17894-"));
  try {
    const file = join(home, "claims.json");
    // JSON is YAML, so claims-check reads it as it reads plan/claims.yaml.
    writeFileSync(file, JSON.stringify(assertions.map((assertion, i) => ({ id: `claim-${i}`, claim: `claim ${i}`, plan_section: "fixture", assertion }))));
    let status: number | null = null;
    const step = shellOut((...args) => { const run = defaultPreflightSpawn(...args); status = run.status; return run; },
      "npm run --silent claims", process.execPath, ["scripts/claims-check.mjs", "--file", file], { cwd: REPO_ROOT });
    const summary = join(home, "summary.json");
    writeFileSync(summary, JSON.stringify({ finishedAt: new Date(Date.now() + 1000).toISOString(), steps: [{ name: "claims", ...step }] }));
    const gate = await runPreopenGate("/nowhere", {
      runGate: async () => ({ exitCode: step.ok ? 0 : 1, summary: readGateSummary(summary, Date.now()) }),
      runPushGate: async () => ({ kind: "skipped", reason: "fixture has no remote" }), scanProcfsWrites: () => [],
    });
    return { status, output: step.detail, gate };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("W1-T17894 criterion 1: the claim's nested proof resolves to one small file that loads nothing from src", () => {
  const parity = readFileSync(join(REPO_ROOT, "test/check-proof-executor-parity.test.ts"), "utf8");
  const pinned = [.../PINNED_NAMING_FILES = \[([^\]]*)\]/.exec(parity)![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  assert.equal(pinned.length, 1, "one file to load, so one load inside the proof's time limit");
  const imports = [...readFileSync(join(REPO_ROOT, pinned[0]!), "utf8").matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]!);
  assert.ok(imports.length > 0, "control: the import scan reads the file");
  assert.deepEqual(imports.filter((from) => !from.startsWith("node:")), []);
});

test("W1-T17894 criterion 2: a claims check that only ran out of time is unmeasured, and still exits 1 for CI", async () => {
  const { status, output, gate } = await gateOver([holds, ranOut]);
  assert.equal(status, 1, "CI still refuses it");
  assert.match(output, /^OUT-OF-TIME {2}claim-1 /m);
  assert.doesNotMatch(output, /THE PLAN IS LYING/);
  assert.equal(gate.kind, "unmeasured", "no step is handed to a repair turn, and it is not a pass");
  assert.ok("reason" in gate);
  assert.equal(gate.reason, "environment: claims");
});

test("W1-T17894 criterion 3: a real claims failure is still handed back for repair, also beside one that ran out of time", async () => {
  const real = { "a false claim": ["exit 1"], "a false claim beside a timeout": ["exit 1", ranOut],
    "a second failed test beside the timeout": [printing(`${TIMED_OUT}\n# fail 2`)], "a failure that names no timeout": [printing("# fail 1")] };
  for (const [name, assertions] of Object.entries(real)) {
    const { status, output, gate } = await gateOver(assertions);
    assert.equal(status, 1, name);
    assert.match(output, /THE PLAN IS LYING/, name);
    assert.equal(gate.kind, "fail", name);
    assert.ok("failedSteps" in gate);
    assert.deepEqual(gate.failedSteps, ["claims"], name);
  }
  const { status, gate } = await gateOver([holds]);
  assert.equal(status, 0, "control: a claim that holds passes");
  assert.equal(gate.kind, "pass");
});
