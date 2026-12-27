import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { runSuiteShiftedMeasured } from "#src/lib/gate-gardener.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEARTBEAT = "test/the-beat-publishes-each-daemons-memory-high.test.ts";

function measuredTap(lines: string[], pass: number, fail: number, skipped = 0, todo = 0) {
  const tests = pass + fail + skipped + todo;
  const output = ["TAP version 13", ...lines, `# tests ${tests}`, `# pass ${pass}`,
    `# fail ${fail}`, "# cancelled 0", `# skipped ${skipped}`, `# todo ${todo}`, ""].join("\r\n");
  return runSuiteShiftedMeasured(REPO_ROOT, HEARTBEAT, 7, {
    includeFailing: true,
    execFile: (_command, args, options) => {
      const destination = args.find((arg) => arg.startsWith("--test-reporter-destination=") && arg.endsWith("tally.json"));
      assert.ok(destination);
      assert.ok(options.env.TMPDIR);
      assert.equal(options.env.FK_SHIFT_DAYS, "7");
      assert.equal(options.env.NODE_V8_COVERAGE, "");
      writeFileSync(destination.slice(destination.indexOf("=") + 1), JSON.stringify({
        summary: { tests, failed: fail }, fileSummaries: [resolve(REPO_ROOT, HEARTBEAT)],
      }));
      if (fail > 0) throw Object.assign(new Error("child failed"), { status: 1, stdout: output });
      return output;
    },
  });
}

test("W1-T17533 criterion 1: a shifted measurement with three not-ok subtests names all three", () => {
  const result = measuredTap([
    "# Subtest: first failure", "not ok 1 - first failure",
    "# Subtest: parent: nested failure",
    "    not ok 1 - nested detail", "not ok 2 - parent: nested failure",
    "# Subtest: third — failure", "not ok 3 - third — failure",
  ], 0, 4);
  assert.deepEqual(result.failing, ["first failure", "parent: nested failure", "third — failure"]);
});

test("W1-T17533 criterion 2: an all-green shifted measurement reports failing as an empty list", () => {
  const result = measuredTap(["# Subtest: green", "ok 1 - green"], 1, 0);
  assert.deepEqual(result, { passed: true, pass: 1, tests: 1, failing: [] });
});

test("W1-T17533 criterion 3: the default executor runs a real shifted heartbeat child", () => {
  const result = runSuiteShiftedMeasured(REPO_ROOT, HEARTBEAT, 7, { includeFailing: true });
  assert.deepEqual(result, { passed: true, pass: 7, tests: 7, failing: [] });
});

test("W1-T17533 criterion 4: passed, pass and tests keep the TAP summary values alongside failing", () => {
  const result = measuredTap([
    "# Subtest: parent", "    ok 1 - nested green", "    not ok 2 - nested red",
    "not ok 1 - parent", "# Subtest: green", "ok 2 - green",
    "ok 3 - skipped # SKIP", "ok 4 - future # TODO",
  ], 2, 2, 1, 1);
  assert.deepEqual(result, { passed: false, pass: 2, tests: 6, failing: ["parent"] });
});
