/**
 * Vitest 5 warns when it cannot create its module cache, and then runs every test without it. The warning names node_modules and an
 * errno, so the gate took it for a broken sandbox and read a step with failed tests as unmeasured. The failed assertion that should
 * have outweighed it went unseen too: Vitest prints in colour, and the colour codes sit before the word.
 * The coloured lines below are what Vitest 5.1.2 printed for one failed assertion and one thrown error with its cache folder missing.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { preopenGateLedgerFields, readGateSummary, runPreopenGate } from "#src/lib/preopen-gate.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const UNIT = "project:test:unit";
const E = "\u001b";
const WARNING = `${E}[1m${E}[30m${E}[43m Vitest ${E}[49m${E}[39m${E}[22m ${E}[33mfsModuleCache is enabled, but its directory "/srv/app/node_modules/.vitest-cache" could not be created (ENOENT: no such file or directory, mkdir '/srv/app/node_modules/.vitest-cache'). Continuing without caching modules on disk. Set \`fsModuleCache: false\` to disable the cache and this warning.${E}[39m`;
const ASSERTION = `${E}[31m${E}[1mAssertionError${E}[22m: expected 1 to be 2 // Object.is equality${E}[39m`;
const THROWN = `${E}[31m${E}[1mError${E}[22m: GET /v1/x: unknown query parameter views${E}[39m`;
const SUMMARY = `${E}[2m      Tests ${E}[22m ${E}[1m${E}[31m2 failed${E}[39m${E}[22m${E}[90m (2)${E}[39m`;
const PASSED = `${E}[2m      Tests ${E}[22m ${E}[1m${E}[32m2 passed${E}[39m${E}[22m${E}[90m (2)${E}[39m`;
const SANDBOX = `${E}[31mError: EACCES: permission denied, open '/srv/app/node_modules/.vite/deps.json'${E}[39m`;

const output = (...lines: string[]): string => [`${UNIT}: FAIL — npm run test:unit`, ...lines].join("\n");

/** The gate's answer for one failed step with this output, and the row it records. */
async function gate(t: TestContext, detail: string, name = UNIT): Promise<{ kind: string; environment: unknown; line: unknown }> {
  const file = join(ownedFixtureDir(t, "gate-colour").dir, "preflight-summary.json");
  writeFileSync(file, JSON.stringify({ finishedAt: new Date(Date.now() + 1000).toISOString(), steps: [{ name, ok: false, detail }] }));
  const result = await runPreopenGate("/nowhere", {
    runGate: async () => ({ exitCode: 1, containment: "sandboxed", summary: readGateSummary(file, Date.now()) }),
    runPushGate: async () => ({ kind: "skipped", reason: "fixture has no remote" }),
    scanProcfsWrites: () => [],
  });
  const row = preopenGateLedgerFields(result);
  return { kind: result.kind, environment: row.environment_steps, line: row.environment_line };
}

const OWN = { kind: "fail", environment: undefined, line: undefined };

test("W1-T19911 criterion 1: a failed assertion printed in colour outweighs a sandbox line", async (t) => {
  assert.deepEqual(await gate(t, output(SANDBOX, ASSERTION)), OWN);
  assert.deepEqual(await gate(t, output(WARNING, ASSERTION, SUMMARY)), OWN);
});

test("W1-T19911 criterion 2: failed tests in the runner's own summary are a real failure, whatever error they threw", async (t) => {
  assert.deepEqual(await gate(t, output(SANDBOX, THROWN, SUMMARY)), OWN);
  assert.deepEqual(await gate(t, output(SANDBOX, "# pass 4", "# fail 2")), OWN);
  assert.equal((await gate(t, output(SANDBOX, PASSED))).kind, "unmeasured", "control: a summary with no failed test proves nothing");
  assert.equal((await gate(t, output(SANDBOX, "# pass 4", "# fail 0"))).kind, "unmeasured", "control: node:test's own zero");
});

test("W1-T19911 criterion 3: Vitest's warning about its cache folder alone is no sandbox fault", async (t) => {
  assert.deepEqual(await gate(t, output(WARNING, THROWN)), OWN);
});

test("W1-T19911 criterion 4: a real sandbox fault stays unmeasured, also beside the cache warning", async (t) => {
  const plain = "Error: EACCES: permission denied, open '/srv/app/node_modules/.vite/deps.json'";
  for (const detail of [output(SANDBOX), output(WARNING, SANDBOX)]) {
    const read = await gate(t, detail);
    assert.deepEqual([read.kind, read.environment], ["unmeasured", [UNIT]]);
    assert.ok(JSON.stringify(read.line).includes(plain), "the row names the real fault, not the warning");
  }
  assert.equal((await gate(t, `${UNIT}: NOT_RUN (static admission refused)\n${SUMMARY}`)).kind, "unmeasured", "a step that never ran");
  assert.equal((await gate(t, `rule-checks: FAIL\n${SANDBOX}\n${SUMMARY}`, "rule-checks")).kind, "unmeasured", "core's own steps are judged as before");
});
