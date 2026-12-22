/**
 * W1-T17853: a passed pull request takes main in again when one of its changed tests names a path that main changed. A name
 * the test only writes into its own fixture counted as well, so a full CI run was spent on a file the test never opens. The
 * tests judged below are texts, each in a form this repository's own tests use.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { sourceFilesATestReads } from "#src/lib/affected-suites.js";
import {
  DEFAULT_SWEEP_POLICY,
  openPrsBehindMain,
  runSweep,
  type ArmedStalledPr,
  type OpenPrView,
  type SweepDeps,
  type SweepPolicy,
} from "#test/helpers/sweep-test.js";

const NOW = 1_800_000_000_000;
const POLICY: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, reviewWaitingBranchRefreshEnabled: true, reviewWaitingBranchRefreshThreshold: 10 };
const SUITE = "test/plan/mine.test.ts";
const HELPER = "test/helpers/fixture-repo.ts";
const CHANGED = "src/lib/sweep.ts";
const BASELINE = "scripts/write-only-ledger-step-baseline.json";
/** Spelled apart, so that this file holds no read of the repository's own source. */
const READ = ["read", "FileSync"].join("");
const LIST = ["readdir", "Sync"].join("");
const ROOT_NAME = ["REPO", "ROOT"].join("_");
const ROOT_IMPORT = `import { ${ROOT_NAME} } from "#test/helpers/repo-root.js";\n`;

const HELPER_THAT_READS_ITS_FIXTURE = `import { execFileSync } from "node:child_process";
export function fixtureRepo(dir: string) { return { dir, git: (...args: string[]) => execFileSync("git", ["-C", dir, ...args]) }; }
export const show = (path: string) => ${READ}(path, "utf8");
`;
const SCRATCH = `import { mkdtempSync, writeFileSync } from "node:fs";
import { fixtureRepo } from "#test/helpers/fixture-repo.js";
const repo = fixtureRepo(mkdtempSync("/tmp/x-"));
const shard = (id: string, files: string[]) => "- id: " + id + files.join();
const write = (rel: string, text: string) => writeFileSync(repo.dir + rel, text);
`;

/** Tests that name a path under src/ and never open it. */
const UNREAD: Record<string, string> = {
  "a template in a fixture record": `${SCRATCH}for (const id of ["a", "b"]) write("plan/x.yaml", shard(id, [\`src/lib/\${id}.ts\`]));\n`,
  "a folder in a comment": `${SCRATCH}// every module of src/lib/ is free to change\n`,
  "a scratch file read back": `${SCRATCH}write("src/lib/", "x");\nconst out = join(repo.dir, "src/lib/");\n${READ}(out, "utf8");\n${READ}(\`\${repo.dir}/src/lib/a.ts\`);\n`,
};
/** Tests that hold the exact name as sample data. */
const SAMPLE: Record<string, string> = {
  "a record's file list": `${SCRATCH}write("plan/x.yaml", "  files: [${CHANGED}]");\n`,
  "a list compared with a result": `const own = { prFiles: ["${CHANGED}"], mainFiles: { files: [], truncated: false } };\n`,
  "a sample beside a read of another file": `${ROOT_IMPORT}const text = ${READ}(join(${ROOT_NAME}, "src", "lib", "plan.ts"), "utf8");\nconst files = ["${CHANGED}"];\n`,
  "an option called repoRoot": `gardener({ repoRoot: dir, files: ["${CHANGED}"] });\n`,
  "a child in a scratch tree": `execFileSync("git", ["add", "${CHANGED}"], { cwd: dir });\n`,
};
/** Two folders up, kept out of the samples so this file itself holds no relative import. */
const UP = "../".repeat(2);
/** Tests that read, import or list the path, or may do so. */
const READING: Record<string, string> = {
  "a read of the exact file": `${ROOT_IMPORT}const text = ${READ}(join(${ROOT_NAME}, "src", "lib", "sweep.ts"), "utf8"); // ${CHANGED}\n`,
  "a read from the working directory": `const text = ${READ}("${CHANGED}", "utf8");\n`,
  "a read of a joined relative path": `const text = ${READ}(join("src/lib", "sweep.ts"), "utf8");\n`,
  "a read below a folder held by a constant": `const LIB = "src/lib";\nconst text = ${READ}(join(LIB, name), "utf8");\n`,
  "an import": `import { runSweep } from "${UP}src/lib/sweep.js"; // ${CHANGED}\n`,
  "an import by alias": `import { runSweep } from "#src/lib/sweep.js"; // ${CHANGED}\n`,
  "a listing": `${ROOT_IMPORT}for (const name of ${LIST}(join(${ROOT_NAME}, "src/lib"))) check(name);\n`,
  "a listing from the working directory": `for (const name of ${LIST}("src/lib")) check(name);\n`,
  "a name put together": `${ROOT_IMPORT}for (const id of ids) ${READ}(join(${ROOT_NAME}, \`src/lib/\${id}.ts\`), "utf8");\n`,
  "a template from the working directory": `for (const id of ids) ${READ}(\`src/lib/\${id}.ts\`, "utf8");\n`,
  "a name in a loop": `for (const path of ["${CHANGED}"]) ${READ}(path, "utf8");\n`,
  "a program run in this tree": `spawnSync(process.execPath, ["scripts/check.mjs", "${CHANGED}"], { encoding: "utf8" });\n`,
  "a runner handed on": `const run = promisify(execFile);\nawait run("git", ["log", "--", "${CHANGED}"]);\n`,
  "a helper given the name": `import { show } from "#test/helpers/fixture-repo.js";\nconst PATH = "${CHANGED}";\nassert.match(show(PATH), /x/);\n`,
  "a helper handed on": `import { show } from "#test/helpers/fixture-repo.js";\nconst texts = ["${CHANGED}"].map(show);\n`,
  "a helper's object given the name": `import { fixtureRepo } from "#test/helpers/fixture-repo.js";\nconst tree = fixtureRepo(".");\ntree.git("log", "--", "${CHANGED}");\n`,
  "a helper that cannot be read": `import { unknown } from "#test/helpers/absent.js";\nconst files = ["${CHANGED}"];\n`,
};

function pr(prNumber: number): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/craigoley/remudero/pull/${prNumber}`, taskId: `W1-T${prNumber}`, reviewState: "success",
    checksState: "green", unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(NOW - 3_600_000).toISOString(),
    headSha: `head${prNumber}`, autoMergeArmed: false, mergeState: "clean", changedFiles: ["src/mine.ts", SUITE],
  };
}

const sourceOf = (suite: string) => (_pr: OpenPrView, path: string): string | undefined =>
  path === SUITE ? suite : path === HELPER ? HELPER_THAT_READS_ITS_FIXTURE : undefined;

/** The updates one sweep asks for when `main` changed since the passed pull request's base, and the ledger rows it writes. */
async function sweepWith(suite: string, main: string[]) {
  const rows: Array<Record<string, unknown>> = [];
  const updated: ArmedStalledPr[] = [];
  const deps = {
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {}, ledgerPath: "/tmp/rmd-w1-t17853-ledger.ndjson",
    runId: "SWEEP-W1-T17853", now: () => NOW, readLedger: () => [],
    appendLine: (_path: string, row: Record<string, unknown>) => { rows.push(row); },
    updateBranch: (candidate: ArmedStalledPr) => { updated.push(candidate); return "updated" as const; },
    behindMainByPr: new Map([[1, 2]]), baseChangedFilesByPr: new Map([[1, { files: main, truncated: false }]]),
    readPrFileSource: sourceOf(suite),
  } as unknown as SweepDeps;
  await runSweep([pr(1)], deps, POLICY);
  return { rows, updated };
}

/** What the sweep selects when the merge step will act on the pull request. */
const selected = (suite: string, main: string[]): ArmedStalledPr[] =>
  openPrsBehindMain([pr(1)], new Map([[1, 2]]), POLICY, new Set(), new Map([[1, { files: main, truncated: false }]]),
    { reachesMergeStep: () => true, readSource: sourceOf(suite) } as Parameters<typeof openPrsBehindMain>[5]);

test("W1-T17853 criterion 1: a passed pull request whose test only writes a src path into its own fixture is not updated when main changes another file in that folder", async () => {
  for (const [label, suite] of Object.entries(UNREAD)) {
    assert.match(suite, /src\/lib\//, `control: ${label} names the folder`);
    assert.deepEqual((await sweepWith(suite, [CHANGED])).updated, [], label);
  }
});

test("W1-T17853 criterion 2: invariant:a-reading-test-still-counts — a test that reads, imports or lists a src path, or reads files from src by a built name, still updates its pull request", async () => {
  for (const [label, suite] of Object.entries(READING)) {
    const { updated } = await sweepWith(suite, [CHANGED]);
    assert.deepEqual(updated.map((c) => [c.updateReason, c.matchingBaseFiles]), [["ready-overlap", [CHANGED]]], label);
  }
  const listing = "export function modules(): string[] { return " + LIST + `(join(${ROOT_NAME}, "src", "lib")); }\n`;
  const suite = `import { modules } from "#test/helpers/modules.js";\nassert.ok(modules().length > 0, "src/lib/ is not empty");\n`;
  assert.deepEqual(sourceFilesATestReads(SUITE, suite, [CHANGED, "src/cli/verb.ts"], () => listing), [CHANGED], "a helper that lists the folder");
});

test("W1-T17853 criterion 3: a passed pull request whose test only holds an exact src file name as sample data is left to the merge step when main changes that file and the ledger step baseline", async () => {
  for (const [label, suite] of Object.entries(SAMPLE)) {
    assert.deepEqual(selected(suite, [CHANGED, BASELINE]), [], label);
    assert.deepEqual((await sweepWith(suite, [CHANGED])).updated, [], `${label}, with no baseline change`);
  }
});

test("W1-T17853 criterion 4: an update caused by a path in a test names that test and the main-changed file, also beside a baseline cause", async () => {
  const reads = READING["a read of the exact file"]!;
  const alone = (await sweepWith(reads, ["src/other.ts", CHANGED])).rows.filter((row) => String(row.step).startsWith("sweep.update_branch."));
  assert.ok(alone.length > 0, "control: the sweep wrote its update rows");
  for (const row of alone) {
    assert.deepEqual([row.matching_base_files, row.matching_test_files], [[CHANGED], [SUITE]], String(row.step));
  }
  const [beside, ...more] = selected(reads, [CHANGED, BASELINE]);
  assert.deepEqual(more, []);
  assert.deepEqual([beside?.matchingBaseFiles, beside?.matchingTestFiles], [[BASELINE, CHANGED], [SUITE]]);

  const own = (await sweepWith(reads, ["src/mine.ts"])).updated;
  assert.deepEqual(own.map((c) => [c.matchingBaseFiles, c.matchingTestFiles]), [[["src/mine.ts"], undefined]], "a shared file names no test");
});

test("W1-T17853 criterion 5: a path outside src/ still counts as before", async () => {
  const golden = "test/fixtures/golden/case.yaml";
  for (const suite of ["// cases live under test/fixtures/golden/\n", `const files = ["${golden}"];\n`]) {
    const { updated } = await sweepWith(suite, [golden, CHANGED]);
    assert.deepEqual(updated.map((c) => c.matchingBaseFiles), [[golden]], suite);
  }
});
