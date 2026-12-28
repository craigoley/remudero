/**
 * A product's own test step could fail on an assertion and still be labelled environment, because one other line of its output
 * named a sandbox path and an errno. The gate then read as unmeasured, and the build was never shown the test it had broken.
 * The row now also keeps the line that made a step environment: the label is decided on the full output, and the row keeps only its tail.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { gateStepIsEnvironment, preopenGateLedgerFields, readGateSummary, runPreopenGate, type PreopenGateResult } from "#src/lib/preopen-gate.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const UNIT = "project:test:unit";
const SANDBOX_LINE = "Error: ENOENT: no such file or directory, open '/srv/app/node_modules/.vite/deps.json'";
const failed = (...lines: string[]): string => [`${UNIT}: FAIL — npm run test:unit`, ...lines].join("\n");

/** One gate whose summary holds these failed steps, and the row it records. */
async function gate(t: TestContext, steps: Record<string, string> | ((home: string) => Record<string, string>)): Promise<{ result: PreopenGateResult; row: Record<string, unknown> }> {
  const home = ownedFixtureDir(t, "gate-label").dir;
  const file = join(home, "preflight-summary.json");
  const details = typeof steps === "function" ? steps(home) : steps;
  writeFileSync(file, JSON.stringify({ finishedAt: new Date(Date.now() + 1000).toISOString(),
    steps: Object.entries(details).map(([name, detail]) => ({ name, ok: false, detail })) }));
  const result = await runPreopenGate("/nowhere", {
    runGate: async () => ({ exitCode: 1, containment: "sandboxed", summary: readGateSummary(file, Date.now()) }),
    runPushGate: async () => ({ kind: "skipped", reason: "fixture has no remote" }),
    scanProcfsWrites: () => [],
  });
  return { result, row: preopenGateLedgerFields(result) };
}

test("gate label criterion 1: a failed assertion outweighs a sandbox line in a project step", async (t) => {
  for (const assertion of [
    "AssertionError: expected 'Off' to be 'On' // Object.is equality",
    "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
    "    code: 'ERR_ASSERTION',",
  ]) {
    const detail = failed(SANDBOX_LINE, " FAIL  tests/unit/switch.test.tsx", assertion);
    assert.equal(gateStepIsEnvironment(detail), true, "control: the sandbox line alone reads as environment");
    const { result, row } = await gate(t, { [UNIT]: detail });
    assert.equal(result.kind, "fail", assertion);
    assert.deepEqual(result.kind === "fail" ? result.failedSteps : [], [UNIT]);
    assert.deepEqual([row.environment_steps, row.environment_line], [undefined, undefined]);
  }
});

test("gate label criterion 2: the row keeps the line that made a step environment", async (t) => {
  const { result, row } = await gate(t, { [UNIT]: failed(SANDBOX_LINE, ...Array.from({ length: 400 }, (_, i) => `later output ${i}`)) });
  assert.equal(result.kind, "unmeasured");
  assert.ok(!(row.failed_detail as Record<string, string>)[UNIT]!.includes("ENOENT"), "control: the kept tail no longer holds the line");
  assert.deepEqual(row.environment_line, { [UNIT]: SANDBOX_LINE });

  const token = `ghp_${"a".repeat(36)}`;
  const scrubbed = await gate(t, (home) => ({
    [UNIT]: failed(`EACCES: permission denied, open '${home}/cache/x' ${token} ${homedir()}/.cache ${"z".repeat(900)}`),
    typecheck: "typecheck: NOT_RUN (static admission refused: headroom 1200 MiB under a 3072 MiB peak)\nmore output",
    claims: "claims: FAIL — npm run claims\nclaims-check: NOT_RUN -- 3 claims ran out of time",
    lint: "lint: FAIL — npm run lint\nbwrap: Can't bind mount /opt/harness: No such file or directory",
  }));
  const lines = scrubbed.row.environment_line as Record<string, string>;
  assert.equal(lines[UNIT]!.length, 300);
  assert.match(lines[UNIT]!, /^EACCES: permission denied, open '\$GATE_HOME\/cache\/x' <redacted> /);
  if (homedir() !== "/") assert.ok(!lines[UNIT]!.includes(homedir()));
  assert.match(lines.typecheck!, /^typecheck: NOT_RUN .* peak\)$/);
  assert.equal(lines.claims, "claims-check: NOT_RUN -- 3 claims ran out of time");
  assert.match(lines.lint!, /^bwrap: /);
});

test("gate label criterion 3: a sandbox fault with no assertion is still environment", async (t) => {
  const cases: Array<[string, string, "unmeasured" | "fail"]> = [
    [UNIT, failed(SANDBOX_LINE), "unmeasured"],
    [UNIT, failed(SANDBOX_LINE, "the AssertionError class is documented here"), "unmeasured"],
    // The step never ran, so an assertion further down is not about this build.
    [UNIT, `${UNIT}: NOT_RUN (static admission refused)\nAssertionError: expected 1 to be 2`, "unmeasured"],
    [UNIT, failed("AssertionError: expected 1 to be 2"), "fail"],
    // Core's own steps are judged as before.
    ["rule-checks", `rule-checks: FAIL\n${SANDBOX_LINE}\nAssertionError: expected 1 to be 2`, "unmeasured"],
  ];
  for (const [name, detail, kind] of cases) {
    const { result, row } = await gate(t, { [name]: detail });
    assert.equal(result.kind, kind, detail);
    assert.deepEqual(row.environment_steps, kind === "unmeasured" ? [name] : undefined);
  }
});
