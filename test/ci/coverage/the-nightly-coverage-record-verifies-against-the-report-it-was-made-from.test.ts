import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-expect-error -- executable .mjs module has no declaration file.
import { lcovSourceCount, main, nodeMajor, policyDigest, PRODUCERS, refusal, sha256 } from "#scripts/coverage-floor.mjs";
// @ts-expect-error -- executable .mjs module has no declaration file.
import { renderCoverageSummary } from "#scripts/coverage-merge-ratchet.mjs";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const env = { ...process.env, GITHUB_REPOSITORY: "acme/coverage", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1",
  GITHUB_EVENT_NAME: "schedule", GITHUB_REF: "refs/heads/main", GITHUB_SHA: "a".repeat(40), NODE_V8_COVERAGE: undefined };

// The nightly's actual renderer can emit external paths, repeated files and unmapped function lines.
function mergedReport() {
  const file = (path: string, count: number) => ({ path: join(REPO_ROOT, path),
    functions: [{ line: 1, name: "covered", count }, { line: undefined, name: "unmapped", count }],
    totalFunctionCount: 2, coveredFunctionCount: count ? 2 : 0,
    branches: [{ line: 1, count }, { line: 2, count: 0 }], totalBranchCount: 2, coveredBranchCount: count ? 1 : 0,
    lines: [{ line: 1, count }, { line: 2, count: 0 }], totalLineCount: 2, coveredLineCount: count ? 1 : 0 });
  return renderCoverageSummary({ workingDirectory: REPO_ROOT, files: [
    file("src/lib/coverage-nightly-intake.ts", 2), file("../external.ts", 1),
    file("src/lib/coverage-nightly-intake.ts", 3), file("scripts/coverage-floor.mjs", 2),
  ] });
}

function stage(t: TestContext, report: string) {
  const { dir } = ownedFixtureDir(t, "w1t17993");
  const original = join(dir, "coverage", "lcov.info"), lcov = join(dir, "lcov.info"), out = join(dir, "provenance.json");
  mkdirSync(join(dir, "coverage"));
  writeFileSync(original, report);
  writeFileSync(lcov, report);
  const shards = join(dir, "coverage-shards");
  for (let n = 1; n <= PRODUCERS[0].shards; n++) {
    const shard = join(shards, `coverage-shard-${n}`);
    mkdirSync(shard, { recursive: true });
    writeFileSync(join(shard, "test-exit"), "0\n");
  }
  const argv = ["provenance", "--producer", "coverage-nightly", "--lcov", lcov, "--shards-dir", shards, "--out", out];
  const run = () => spawnSync(process.execPath, [join(REPO_ROOT, "scripts/coverage-floor.mjs"), ...argv],
    { cwd: REPO_ROOT, env, encoding: "utf8" });
  // The spawned CLI blanks NODE_V8_COVERAGE, so only this in-process call is measured by coverage.
  const runInProcess = (): number => main(argv, env);
  return { run, runInProcess, lcov, out, original };
}

test("W1-T17993 criterion 1: a merged report in its real shape gives a record that verifies", (t) => {
  const staged = stage(t, mergedReport()), result = staged.run();
  assert.equal(result.status, 0, result.stderr);
  const lcov = readFileSync(staged.lcov), provenance = JSON.parse(readFileSync(staged.out, "utf8"));
  assert.equal(provenance.lcov_sources, 2);
  assert.equal(provenance.lcov_sha256, sha256(lcov));
  const candidate = { conclusion: "success", event: "schedule", databaseId: 123, attempt: 1, headBranch: "main",
    headSha: env.GITHUB_SHA, createdAt: new Date(Date.parse(provenance.created_at) - 60_000).toISOString() };
  assert.equal(refusal({ producer: PRODUCERS[0], candidate, provenance, lcov,
    consumer: { repository: env.GITHUB_REPOSITORY, nodeMajor: nodeMajor(), policyDigest: policyDigest() },
    now: new Date(provenance.created_at) }), null);
  assert.equal(lcovSourceCount(lcov.toString("utf8") + "SF:src/cut.ts\nDA:1,1\n"), 0, "the verifier stays strict");
  assert.equal(readFileSync(staged.original, "utf8"), mergedReport(), "the absolute ratchet's report is untouched");
});

test("W1-T17993 criterion 2: the stored report names each repository file once with matching totals", (t) => {
  const input = mergedReport().replace("SF:src/lib/coverage-nightly-intake.ts", `SF:${join(REPO_ROOT, "src/lib/coverage-nightly-intake.ts")}`)
    .replace("FNDA:2,unmapped", "FNDA:undefined,unmapped").replace("BRDA:2,1,0,0", "BRDA:2,1,0,-")
    .replaceAll("LF:2", "LF:99").replaceAll("BRF:2", "BRF:99").replaceAll("\n", "\r\n");
  const staged = stage(t, input), result = staged.run();
  assert.equal(result.status, 0, result.stderr);
  const report = readFileSync(staged.lcov, "utf8");
  assert.equal(report.includes("\r"), false);
  const records = report.split("end_of_record\n").filter(block => block.includes("SF:"));
  assert.deepEqual(records.map(block => /^SF:(.*)$/m.exec(block)![1]), ["src/lib/coverage-nightly-intake.ts", "scripts/coverage-floor.mjs"]);
  for (const [index, block] of records.entries()) {
    const lines = [...block.matchAll(/^DA:(\d+),(\d+)$/gm)], branches = [...block.matchAll(/^BRDA:(\d+,\d+,\d+),(\d+|-)$/gm)];
    assert.equal(new Set(lines.map(row => row[1])).size, lines.length);
    assert.equal(new Set(branches.map(row => row[1])).size, branches.length);
    for (const [label, expected] of [["LF", lines.length], ["LH", lines.filter(row => Number(row[2]) > 0).length],
      ["BRF", branches.length], ["BRH", branches.filter(row => Number(row[2]) > 0).length]] as const) {
      assert.equal(Number(new RegExp(`^${label}:(\\d+)$`, "m").exec(block)![1]), expected);
    }
    assert.match(block, new RegExp(`^DA:1,${index === 0 ? 5 : 2}$`, "m"));
    assert.match(block, new RegExp(`^BRDA:1,0,0,${index === 0 ? 5 : 2}$`, "m"));
    assert.doesNotMatch(block, /^FN:undefined,/m);
    assert.doesNotMatch(block, /^FNDA:undefined,/m);
    assert.match(block, /^FN:1,covered$/m);
  }
  assert.equal(lcovSourceCount(report), 2);
  assert.equal(staged.run().status, 0);
  assert.equal(readFileSync(staged.lcov, "utf8"), report, "normalization is stable");
});

test("W1-T17993 criterion 3: a report that counts no source fails the step with its reason", (t) => {
  for (const report of ["", "TN:\nSF:../external.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record\n",
    "SF:src/empty.ts\nLF:0\nLH:0\nend_of_record\n"]) {
    const staged = stage(t, report), result = staged.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /coverage-floor:.*no measured repository source/i);
    assert.equal(existsSync(staged.out), false);
    assert.equal(readFileSync(staged.lcov, "utf8"), report, "refusal does not rewrite the input");
  }
});

test("W1-T17993 criterion 4: a report cut inside a record is refused", (t) => {
  const complete = mergedReport();
  for (const report of [complete.slice(0, complete.lastIndexOf("end_of_record")),
    complete + "SF:../external.ts\nDA:1,1\n", complete.replace(/^DA:1,2$/m, "DA:1,broken")]) {
    const staged = stage(t, report), result = staged.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /coverage-floor:.*(unterminated|invalid DA)/i);
    assert.equal(existsSync(staged.out), false);
    assert.equal(readFileSync(staged.lcov, "utf8"), report);
  }
  const malformed = stage(t, "SF:src/example.ts\nDA:1,not-a-count\nLF:1\nLH:0\nend_of_record\n");
  assert.equal(lcovSourceCount(readFileSync(malformed.lcov, "utf8")), 0);
});

test("W1-T17993: normalized LCOV rows and refusals are observable", (t) => {
  const valid = stage(t, [
    "TN:", "SF:src/normalized.ts", "FN:1,covered", "FNDA:2,covered", "FN:bad,discarded",
    "FNDA:nope,discarded", "FNF:1", "FNH:1", "DA:1,2", "BRDA:1,0,0,-", "BRDA:1,0,1,3",
    "LF:88", "LH:88", "BRF:88", "BRH:88", "end_of_record", "",
  ].join("\n"));
  assert.equal(valid.runInProcess(), 0);
  const report = readFileSync(valid.lcov, "utf8");
  assert.equal(JSON.parse(readFileSync(valid.out, "utf8")).lcov_sha256, sha256(Buffer.from(report)));
  assert.match(report, /^FN:1,covered$/m);
  assert.match(report, /^FNDA:2,covered$/m);
  assert.doesNotMatch(report, /discarded|FN:bad/);
  assert.match(report, /^FNF:1$/m);
  assert.match(report, /^FNH:1$/m);
  assert.match(report, /^BRDA:1,0,0,0$/m);
  assert.match(report, /^BRDA:1,0,1,3$/m);
  assert.match(report, /^BRF:2$/m);
  assert.match(report, /^BRH:1$/m);

  for (const [input, reason] of [
    ["SF:src/invalid-da.ts\nDA:1,broken\nend_of_record\n", /invalid DA row/],
    ["SF:src/invalid-row.ts\nZZ:unsupported\nend_of_record\n", /invalid row: ZZ:unsupported/],
  ] as const) {
    const refused = stage(t, input);
    assert.throws(refused.runInProcess, reason);
    assert.equal(existsSync(refused.out), false);
    assert.equal(readFileSync(refused.lcov, "utf8"), input, "refusal does not rewrite the input");
  }
});
