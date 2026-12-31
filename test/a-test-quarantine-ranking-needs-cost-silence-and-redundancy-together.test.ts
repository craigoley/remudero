import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @ts-expect-error The JavaScript script has no declaration file.
const { rankQuarantineCandidates } = await import("#scripts/test-quarantine-candidates.mjs") as {
  rankQuarantineCandidates(
    costs: Record<string, number>,
    failures: Record<string, number>,
    runCount: number,
    killsBySuite: ReadonlyMap<string, ReadonlySet<string>>,
  ): Array<{ suite: string; costMs: number; runCount: number; coveringSuite: string }>;
};

const slow = "test/slow.test.ts";
const medium = "test/medium.test.ts";
const cheap = "test/cheap.test.ts";
const cover = "test/cover.test.ts";
const other = "test/other.test.ts";

test("test/a-test-quarantine-ranking-needs-cost-silence-and-redundancy-together.test.ts ranks proven candidates by measured cost", () => {
  const costs = { [slow]: 100, [medium]: 80, [other]: 30, [cover]: 20, [cheap]: 5 };
  const failures = { [slow]: 0, [medium]: 0 };
  const kills = new Map([
    [slow, new Set(["first", "second"])],
    [medium, new Set(["third"])],
    [other, new Set(["first"])],
    [cover, new Set(["first", "second", "third"])],
  ]);
  assert.deepEqual(rankQuarantineCandidates(costs, failures, 4, kills), [
    { suite: slow, costMs: 100, runCount: 4, coveringSuite: cover },
    { suite: medium, costMs: 80, runCount: 4, coveringSuite: cover },
  ]);
});

test("W1-T11917 criterion 2: excludes cheap, failing, and independently uncovered suites", () => {
  const costs = { [slow]: 100, [medium]: 90, [other]: 80, [cover]: 10, [cheap]: 5, "test/base.test.ts": 1 };
  const failures = { [slow]: 1, [medium]: 0, [other]: 0, [cover]: 0, [cheap]: 0 };
  const kills = new Map([
    [slow, new Set(["first"])],
    [medium, new Set(["first", "second"])],
    [other, new Set(["second"])],
    [cheap, new Set(["first"])],
    [cover, new Set(["first", "second", "third"])],
  ]);
  // A different suite must cover the whole set. Two partial matches together are insufficient.
  const partial = new Map(kills);
  partial.set(cover, new Set(["first"]));
  assert.deepEqual(rankQuarantineCandidates(costs, { ...failures, [other]: 1 }, 3, partial), []);
  assert.deepEqual(rankQuarantineCandidates(costs, failures, 0, kills), []);
  assert.deepEqual(rankQuarantineCandidates(costs, failures, 3, kills), [
    { suite: medium, costMs: 90, runCount: 3, coveringSuite: cover },
    { suite: other, costMs: 80, runCount: 3, coveringSuite: cover },
  ]);
});

test("W1-T11917 criterion 3: reports from existing formats and leaves every input byte-identical", t => {
  const root = mkdtempSync(join(tmpdir(), "rmd-quarantine-ranking-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "test"));
  mkdirSync(join(root, "scripts"));
  const tests = [slow, medium, cheap, cover];
  const sources = [...tests, "scripts/test-tier-manifest.json"];
  for (const path of sources) writeFileSync(join(root, path), `{}\n`);
  const write = (path: string, data: unknown) => writeFileSync(join(root, path), JSON.stringify(data));
  write("durations.json", { version: 1, files: { [slow]: 100, [medium]: 80, [cover]: 20, [cheap]: 10 } });
  const results = (path: string, failed?: string) => writeFileSync(join(root, path), [
    ...tests.map(suite => ({ suite, passed: suite !== failed })),
    { finished: true, success: failed === undefined },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  results("first.ndjson", medium);
  results("second.ndjson");
  write("mutation.json", {
    schemaVersion: "1.0",
    testFiles: Object.fromEntries(tests.map((suite, index) => [suite, { tests: [{ id: String(index), name: suite }] }])),
    files: { "src/library.ts": { mutants: [{ id: "1", status: "Killed", killedBy: ["0", "1", "3"] }] } },
  });
  const snapshot = () => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => {
      const path = join(entry.parentPath, entry.name);
      return [path, readFileSync(path)];
    }));
  const before = snapshot();
  const run = (report: string, second = "second.ndjson") => spawnSync(process.execPath, [
    join(REPO_ROOT, "scripts/test-quarantine-candidates.mjs"),
    "--duration", "durations.json", "--results", "first.ndjson", "--results", second, "--mutation", report,
  ], { cwd: root, encoding: "utf8" });
  const report = run("mutation.json");
  assert.equal(report.status, 0, report.stderr);
  assert.deepEqual(JSON.parse(report.stdout), {
    runCount: 2, unattributedKills: 0, warnings: [],
    candidates: [{ suite: slow, costMs: 100, runCount: 2, coveringSuite: cover }],
  });
  assert.deepEqual(snapshot(), before);

  const aggregate = run(join(REPO_ROOT, "test/fixtures/mutation-ratchet/real-runner-mixed.json"));
  assert.equal(aggregate.status, 0, aggregate.stderr);
  const parsed = JSON.parse(aggregate.stdout);
  assert.ok(parsed.unattributedKills > 0);
  assert.deepEqual(parsed.candidates, []);

  writeFileSync(join(root, "partial.ndjson"), JSON.stringify({ suite: slow, passed: true }) + "\n");
  const partial = run("mutation.json", "partial.ndjson");
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /expected complete suite results/);
  assert.equal(partial.stdout, "");

  write("invalid-mutation.json", { schemaVersion: "1.0", files: [] });
  const invalid = run("invalid-mutation.json");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /invalid-mutation\.json: expected a Stryker JSON report/);
  assert.equal(invalid.stdout, "");

  write("duplicate-mutants.json", {
    schemaVersion: "1.0",
    files: { "src/library.ts": { mutants: [
      { id: "1", status: "Survived" },
      { id: "1", status: "Survived" },
    ] } },
  });
  const duplicate = run("duplicate-mutants.json");
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /duplicate-mutants\.json: missing or duplicate mutant ID for src\/library\.ts/);
  assert.equal(duplicate.stdout, "");
});
