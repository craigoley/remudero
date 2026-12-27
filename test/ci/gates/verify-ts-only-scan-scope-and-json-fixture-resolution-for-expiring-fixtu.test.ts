// @not-a-rule-suite: exercises fixture census behavior over disposable inputs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject — synthetic suite text is input to the fixture census.
// @census-reads: none — the census reads only this suite's disposable fixtures.
// @ts-expect-error The JavaScript census is outside the TypeScript project.
const { main, listJsonFixtureFiles, censusExpiringFixtures } = await import("#scripts/expiring-fixture-census.mjs");

test("W1-T18504 criterion 1: script scan excludes non‑.ts files", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-ts-scan-"));
  try {
    const candidates = [
      "test/zzz-scope.test.ts", "test/nested/zzz-scope.test.ts",
      "test/zzz-scope.test.js", "test/nested/zzz-scope.test.mjs",
      "test/zzz-scope.test.tsx", "test/zzz-scope.test.txt",
    ];
    for (const file of candidates) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), 'const row = { updatedAt: "2030-01-01T00:00:00Z" };\n');
    }
    // Reuse Git's real pathspec engine against an untracked tree; no index or commit is written.
    const listed = (args: string[]) => execFileSync("git", [
      "-C", REPO_ROOT, "--work-tree", root, args[0]!, "--others", "--exclude-standard", ...args.slice(1),
    ], { encoding: "utf8" });
    assert.deepEqual(listed(["ls-files", "test/*"]).trim().split("\n").sort(), [...candidates].sort());
    const reads: string[] = [];
    const logs: string[] = [];
    const code = await main({
      execFile: (command: string, args: string[]) => {
        if (command === "git" && args[0] === "ls-files") return listed(args);
        if (command === "node") return JSON.stringify({ staleDays: 14 });
        throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
      },
      readFile: (file: string) => {
        if (file === "scripts/json-fixture-iso-classification.json") return "[]";
        reads.push(file);
        return readFileSync(join(root, file), "utf8");
      },
      listJsonFixtures: () => [],
      now: () => Date.parse("2030-02-01T00:00:00Z"),
      assertAged: () => undefined,
      assertComplete: () => undefined,
      recordedPopulationByFile: {},
      env: { CENSUS_MAIN_BRANCH_RUN: "1" },
      log: (line: string) => logs.push(line),
    });
    assert.equal(code, 0);
    assert.deepEqual(reads.sort(), ["test/nested/zzz-scope.test.ts", "test/zzz-scope.test.ts"]);
    assert.match(logs.join("\n"), /2 fixture stamp\(s\) measured/);
    assert.doesNotMatch(logs.join("\n"), /unavailable/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T18504 criterion 2: fixture resolution yields expected objects", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-json-resolution-"));
  try {
    const fixture = "test/fixtures/nested/pulls.json";
    const suite = "test/ci/reader.test.ts";
    const expected = [{ number: 7, updated_at: "2030-01-05T00:00:00Z", state: "open" }];
    mkdirSync(dirname(join(root, fixture)), { recursive: true });
    mkdirSync(dirname(join(root, suite)), { recursive: true });
    writeFileSync(join(root, fixture), JSON.stringify(expected, null, 2));
    writeFileSync(join(root, suite), [
      "// expiring-fixture: exempt -- synthetic fixture for reader association",
      'const rows = loadJson("../fixtures/nested/pulls.json");',
    ].join("\n"));
    writeFileSync(join(root, "test/fixtures/nested/notes.txt"), "not JSON");
    const files = listJsonFixtureFiles(join(root, "test/fixtures"))
      .map((file: string) => relative(root, file).split("\\").join("/"));
    assert.deepEqual(files, [fixture]);
    const readFile = (file: string) => readFileSync(join(root, file), "utf8");
    assert.deepEqual(JSON.parse(readFile(files[0]!)), expected);
    const result = censusExpiringFixtures({
      files: [suite, ...files], readFile,
      now: Date.parse("2030-01-15T00:00:00Z"), thresholdDays: 14,
    });
    assert.equal(result.population, 1);
    assert.deepEqual(result.populationByFile, { [fixture]: 1 });
    assert.deepEqual(result.reported, []);
    assert.equal(result.exempt.length, 1);
    assert.equal(result.exempt[0].file, fixture);
    assert.equal(result.exempt[0].stamp, expected[0]!.updated_at);
    assert.equal(result.exempt[0].daysLeft, 4);
    assert.deepEqual(result.exempt[0].readerSuites, [suite]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
