import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import { main, OVER_CAPACITY_EXIT, reusableAuthorStages } from "#scripts/preflight-author.mjs";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD_REF = "run-W1-T12304-1798659140500";
const SUITE = "test/leaf.test.ts";
const GiB = 1024 ** 3;
const cpuObservation = { load: { load1: 24 }, psiSome: { avg10: 95 } };
const capacity = {
  outcome: "over_capacity", waitedMs: 2_700_000, cpuObservation,
  note: "NOT_RUN: OVER_CAPACITY after 2700s; load per effective core 3 (line 1.5), CPU PSI some avg10 95 (line 40)",
};

function run(t: TestContext, denial: { outcome: string; note: string; waitedMs: number }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}author-suite-refusal-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, ".nvmrc"), `${process.versions.node}\n`);
  writeFileSync(join(root, SUITE), "import { test } from 'node:test'; test('leaf', () => {});\n");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  copyFileSync(join(REPO_ROOT, "package-lock.json"), join(root, "package-lock.json"));

  const diagnostics: string[] = [];
  const stderr = t.mock.method(console, "error", (line: string) => { diagnostics.push(line); });
  const stdout = t.mock.method(console, "log", () => {});
  let admissions = 0;
  let suiteStarts = 0;
  const exitCode = main(["--head-ref", HEAD_REF], {
    root,
    select: () => ({ fullRun: false, suites: [SUITE], reasons: ["fixture"] }),
    host: () => ({ cores: 8, load1: 0, headroomBytes: 8 * GiB }),
    testSlot: { dir: join(root, "slots"), memoryHeadroom: () => 64 * GiB, log: () => {} },
    admitHost: () => undefined,
    enqueueTestSlot: () => ({
      ticketed: true, position: 1, note: "queued", setPrice() {}, cancel() {},
      admit() {
        admissions++;
        return { executionAllowed: false, concurrency: 1, refresh() {}, release() {}, ...denial };
      },
    }),
    spawn(file: string, args: string[]) {
      if (args.includes("--test") || args.some(arg => arg.endsWith(SUITE))) suiteStarts++;
      const command = args.join(" ");
      let status = 0;
      let stdout = "";
      if (file === "git") {
        if (command === "rev-parse --is-inside-work-tree") stdout = "true\n";
        if (command === "rev-parse --is-shallow-repository") stdout = "false\n";
        if (command.startsWith("config --local")) status = 1;
        if (command === "rev-parse HEAD") stdout = `${"a".repeat(40)}\n`;
        if (command === "rev-parse origin/main") stdout = `${"b".repeat(40)}\n`;
        if (command.startsWith("log -1")) stdout = "fix: change the leaf\n\nRemudero-Task: W1-T12304\n";
        if (command.startsWith("diff --name-only")) stdout = "src/leaf.ts\0";
      }
      return { status, signal: null, stdout, stderr: "" };
    },
  });
  stderr.mock.restore();
  stdout.mock.restore();
  assert.equal(admissions, 1, diagnostics.join("\n"));
  assert.equal(suiteStarts, 0);
  const receipt = JSON.parse(readFileSync(join(root, "coverage/preflight-author.json"), "utf8"));
  return { exitCode, diagnostics, receipt };
}

test("W1-T12304 criterion 1: suite slot capacity refusal produces an over capacity author receipt", t => {
  const { exitCode, diagnostics, receipt } = run(t, capacity);
  assert.equal(exitCode, OVER_CAPACITY_EXIT);
  assert.equal(receipt.verdict, "over-capacity");
  assert.deepEqual(receipt.hostCapacity, [{ stage: "suites", state: "not-run", waitedMs: capacity.waitedMs, cpuObservation }]);
  assert.equal(receipt.affectedTestsNotRunReason, capacity.note);
  assert.ok(diagnostics.some(line => line.startsWith("author preflight NOT_RUN: OVER_CAPACITY")));
  assert.deepEqual(reusableAuthorStages(receipt, receipt).stages.map((stage: { name: string }) => stage.name),
    ["census-precheck", "static-preflight"]);
});

test("W1-T12304 criterion 2: capacity refusal cannot authorize publication", t => {
  const { receipt } = run(t, capacity);
  assert.equal(receipt.capacityInconclusive, true);
  assert.equal(receipt.pushEligible, false);
  assert.match(receipt.pushEligibleReason, /OVER_CAPACITY/);
});

test("W1-T12304 criterion 3: non-capacity NOT_RUN remains refused", t => {
  for (const [outcome, note] of [
    ["wait_bound_exceeded", "NOT_RUN: private coordination requires an admitted lease (wait_bound_exceeded); waited 2700s"],
    ["slot_unavailable", "NOT_RUN: covered work has not been proven ended (slot_unavailable); queue unavailable"],
    ["acquired", "NOT_RUN: slot mutation guard cleanup is incomplete; owner-lane recovery required"],
  ]) {
    const { exitCode, diagnostics, receipt } = run(t, { outcome, note, waitedMs: 0 });
    assert.equal(exitCode, 1, note);
    assert.equal(receipt.verdict, "refused", note);
    assert.equal(receipt.capacityInconclusive, undefined, note);
    assert.ok(diagnostics.includes(`author preflight REFUSED: author preflight NOT_RUN (${note})`));
  }
  assert.equal(run(t, capacity).receipt.verdict, "over-capacity");
});
