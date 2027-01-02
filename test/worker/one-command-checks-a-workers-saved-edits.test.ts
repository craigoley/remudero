/**
 * W1-T20810: a build asked for its fixed checks one call at a time, and each call sent the whole conversation to the model
 * again. Two of those checks measured the committed diff, so for a worker whose edits the harness commits they said nothing.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { CENSUS_ADMITTED_MEMBERS, CI_PARITY_TABLE, FAST_GATE_STEPS, PR_WORKFLOW_PARITY_TABLE } from "#src/lib/ci-parity.js";
import { CHECK_EDITS_COMMAND, hasCheckEdits, outputContractLines, ratchetContractLines, renderAnchorBlock } from "#src/lib/compaction.js";
import { renderFixPrompt, renderImplementPrompt } from "#src/lib/prompt-render.js";
// @ts-ignore the executable .mjs module has no declaration file.
import { CHECKS, checkEdits, main, readEdits, report, withEditsCommitted } from "#scripts/check-edits.mjs";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Tree = Record<string, string>;
type Result = { name: string; status: "passed" | "failed" | "not measured"; text?: string; note?: string };
type Check = { name: string; needs: string; run: (edits: { changed: string[] }) => unknown };
const SUITE = "test/bound-kind-declared.test.ts";
const BASE: Tree = {
  "package.json": JSON.stringify({ type: "module" }),
  "scripts/census-precheck.mjs": "// the real script runs from this repository\n",
  "scripts/clock-signature-baseline.json": "{}",
  "scripts/fixture-copy-baseline.json": JSON.stringify({ gitInitSites: 0, gitInitFiles: 0, repoBuilderFunctionNames: 0, ledgerHelperNames: 0 }),
  "scripts/source-size-ratchet.mjs": "",
  "scripts/coverage-session-blanking-check.mjs": "",
  "scripts/test-tier-manifest.json": JSON.stringify({ thresholdMs: 5000, files: { "test/one.test.ts": 10 } }),
  "src/a.ts": "export const a = 1;\n",
  "test/one.test.ts": "export {};\n",
};

function write(dir: string, tree: Tree): void {
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** A checkout whose branch has one commit over `main`, like a worker's. */
function checkout(t: TestContext, extra: Tree = {}): GitRepo {
  const repo = gitRepo({ scope: t });
  write(repo.dir, { ...BASE, ...extra });
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "the base");
  repo.git("switch", "--quiet", "-c", "work");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"));
  return repo;
}

async function ask(repo: GitRepo, checks: readonly Check[] = CHECKS): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  return { code: await main(["--root", repo.dir, "--base", "main"], { log: (line: string) => lines.push(line), checks }), lines };
}

const named = (name: string): Check => (CHECKS as Check[]).find((check) => check.name === name)!;
const answers = (...results: Partial<Result>[]): Check[] =>
  results.map((result, i) => ({ name: `check ${i + 1}`, needs: "package.json", run: () => ({ status: "passed", ...result }) }));
const builder = (name: string) => `function ${name}(t: unknown): { dir: string; commit: string } { return build(t); }\n`;
const ADDED = "test/worker/a-stale-tree-is-refused.test.ts";

test("W1-T20810: one command checks saved edits that are not committed yet", async (t) => {
  const repo = checkout(t);
  assert.equal((await ask(repo)).code, 0, "nothing is edited");
  const index = () => readFileSync(join(repo.dir, ".git", "index")).toString("hex");
  const before = index();

  // One edit for each check whose answer is a failure: a new file, a changed file and a file taken away.
  write(repo.dir, { [ADDED]: builder(["stale", "Clone"].join("")), "src/a.ts": "export const a = 1;\nexport const A_MAX = 2;\n",
    "test/two.test.ts": "const env = { ...process.env };\ndelete env.NODE_V8_COVERAGE;\n" });
  rmSync(join(repo.dir, "test/one.test.ts"));
  const { results, changed } = await checkEdits({ root: repo.dir, base: "main" }) as { results: Result[]; changed: string[] };
  assert.deepEqual(changed, ["src/a.ts", "test/one.test.ts", "test/two.test.ts", ADDED]);
  assert.deepEqual(results.map((r) => [r.name, r.status]), [["census counts", "failed"], ["source size", "passed"], ["coverage blanking", "failed"], ["test tiers", "failed"]]);
  assert.match(results[0]!.text!, /repoBuilderFunctionNames 1 > baseline 0/, "the new file is counted");
  assert.equal(results[1]!.note, "1 source file(s) changed by +1 line(s)");
  assert.match(results[2]!.text!, /test\/two\.test\.ts:2: delete env\.NODE_V8_COVERAGE -- this is a NO-OP/);
  assert.match(results[3]!.text!, /names a test file that is gone: test\/one\.test\.ts\. Take its row out/);
  assert.equal(index(), before, "the worker's index is only read");
});

test("W1-T20810: a clean run prints one line and a failed run prints only its failures", async (t) => {
  const repo = checkout(t);
  write(repo.dir, { "src/a.ts": "export const a = 2;\n" });
  const clean = await ask(repo);
  assert.deepEqual(clean, { code: 0, lines: ["check-edits: OK, 4 checks passed on 1 changed file(s) against main; 1 source file(s) changed by +0 line(s)"] });

  const red = await ask(repo, answers({ note: "a remark" }, { status: "failed", text: "the count grew. Record it as:\n  \"src/a.ts\": 3" }, {}));
  assert.deepEqual(red, { code: 1, lines: ["check-edits: 1 of 3 checks did not pass on 1 changed file(s) against main",
    "== check 2: FAILED", "the count grew. Record it as:\n  \"src/a.ts\": 3"] });
});

test("W1-T20810: a check that could not run is not a pass", async (t) => {
  const repo = checkout(t, { "scripts/typecheck.mjs": "console.error('no memory was free'); process.exit(75);\n" });
  write(repo.dir, { "src/a.ts": "export const a = 2;\n" });
  const busy = await ask(repo, [named("typecheck"), named("source size")]);
  assert.deepEqual(busy, { code: 2, lines: ["check-edits: 1 of 2 checks did not pass on 1 changed file(s) against main",
    "== typecheck: NOT MEASURED, which is not a pass", "no memory was free"] });

  const thrown = { ...answers({})[0]!, run: () => { throw new Error("the table is unreadable"); } };
  assert.deepEqual((await ask(repo, [thrown])).lines.slice(1), ["== check 1: NOT MEASURED, which is not a pass", "the table is unreadable"]);
  assert.equal((await ask(repo, [thrown, ...answers({ status: "failed", text: "red" })])).code, 1, "a failure is still a failure");

  rmSync(join(repo.dir, "scripts/typecheck.mjs"));
  assert.match((await ask(repo, [named("typecheck")])).lines.join("\n"), /scripts\/typecheck\.mjs is gone from your edits/);
  assert.equal((await ask(repo, [{ ...thrown, needs: "never/here.mjs" }])).code, 2, "a repository with none of the checks has no verdict");
  const lines: string[] = [];
  assert.equal(await main(["--root", repo.dir, "--base", "no-such-branch"], { log: (line: string) => lines.push(line) }), 2);
  assert.match(lines.join("\n"), /^check-edits: NOT MEASURED, which is not a pass: git merge-base: /);
});

test("the typecheck fails on a type error and is skipped for an edit it cannot read", async (t) => {
  const repo = checkout(t, { "scripts/typecheck.mjs": "console.log('{\"step\":\"typecheck.cold\"}'); console.log('src/a.ts(1,1): error TS2322: no'); process.exit(2);\n" });
  write(repo.dir, { "notes.md": "a note\n" });
  assert.equal((await ask(repo, [named("typecheck")])).code, 0);
  write(repo.dir, { "src/a.ts": "export const a: string = 2;\n" });
  assert.deepEqual(await ask(repo, [named("typecheck")]), { code: 1, lines: ["check-edits: 1 of 1 checks did not pass on 2 changed file(s) against main",
    "== typecheck: FAILED", "src/a.ts(1,1): error TS2322: no"] });
  write(repo.dir, { "scripts/typecheck.mjs": "process.kill(process.pid, 'SIGKILL');\n" });
  assert.equal((await ask(repo, [named("typecheck")])).code, 2);
  write(repo.dir, { "scripts/typecheck.mjs": "" });
  assert.equal((await ask(repo, [named("typecheck")])).code, 0);
});

test("the census suites run on the saved edits as if committed, and a suite main already fails is main's", async (t) => {
  assert.ok(CENSUS_ADMITTED_MEMBERS.some((member) => member.testFile === SUITE && member.walks?.includes("src/")), "the suite this fixture stands in for");
  const suite = (wanted: string) => `import { execFileSync } from "node:child_process";\nimport { test } from "node:test";\n` +
    `test("held", () => { if (!execFileSync("git", ["show", "HEAD:src/a.ts"], { encoding: "utf8" }).includes(${JSON.stringify(wanted)})) throw new Error("red"); });\n`;
  const repo = checkout(t, { [SUITE]: suite("a = 1"), "src/lib/ci-parity.ts": "export {};\n" });
  const suites = named("census suites");
  assert.deepEqual((await ask(repo, [suites])).lines, ["check-edits: OK, 1 checks passed on 0 changed file(s) against main"], "no edit joins no suite");

  write(repo.dir, { "src/a.ts": "export const a = 1;\nexport const b = 1;\n" });
  const joined = await ask(repo, [suites]);
  assert.equal(joined.code, 0, joined.lines.join("\n"));
  assert.match(joined.lines[0]!, /; 1 census suite\(s\) run$/);

  const wholeTree = "test/architecture-fitness.test.ts";
  write(repo.dir, { [wholeTree]: "throw new Error('never started');\n" });
  assert.match((await ask(repo, [suites])).lines.join("\n"), /census suite\(s\) run, left to the check before the pull request: test\/architecture-fitness\.test\.ts$/);
  rmSync(join(repo.dir, wholeTree));

  write(repo.dir, { "src/a.ts": "export const a = 2;\n" });
  const broken = await ask(repo, [suites]);
  assert.equal(broken.code, 1, "the suite reads the saved edit out of git");
  assert.match(broken.lines.join("\n"), /census-suite: test\/bound-kind-declared\.test\.ts fails — run npm run census:bound-kind\n {2}held\n {4}'?red/,
    "what failed is said, so nobody has to run it again to read it");
  assert.equal(repo.git("rev-parse", "HEAD"), repo.git("rev-parse", "main"), "nothing was committed in the worker's checkout");

  write(repo.dir, { [SUITE]: suite("never there") });
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "red on both sides");
  repo.git("branch", "--force", "main");
  write(repo.dir, { "src/a.ts": "export const a = 3;\n" });
  assert.equal((await ask(repo, [suites])).code, 0, "a suite the merge base fails too is not this change's");

  // Main's own failure stays out of the answer when the same edits also break a suite.
  const other = "test/ledger-literal-census.test.ts";
  write(repo.dir, { [other]: suite("a = 3").replace('"held"', '"mine"') });
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "a suite that holds on both sides");
  repo.git("branch", "--force", "main");
  write(repo.dir, { "src/a.ts": "export const a = 4;\n" });
  const both = (await ask(repo, [suites])).lines.join("\n");
  assert.match(both, /census-suite: test\/ledger-literal-census\.test\.ts fails[^]*\n {2}mine\n/);
  assert.doesNotMatch(both, /bound-kind|\n {2}held\n/);
  write(repo.dir, { [other]: suite("a = 4"), "src/a.ts": "export const a = 4;\n" });

  write(repo.dir, { [SUITE]: "process.exit(1);\n" });
  const unread = await ask(repo, [suites]);
  assert.notEqual(unread.code, 0, unread.lines.join("\n"));
});

test("the private copy holds new, changed and deleted files and is taken away", (t) => {
  const repo = checkout(t, { "docs/a.md": "one\n", "docs/old.md": "old\n" });
  write(repo.dir, { "docs/a.md": "two\n", "docs/new.md": "export {};\n" });
  rmSync(join(repo.dir, "docs/old.md"));
  const edits = readEdits(repo.dir, "main");
  const seen = withEditsCommitted(edits, (copy: string, moveTo: (commit: string) => void, edited: string) => {
    const tree = () => [readFileSync(join(copy, "docs/a.md"), "utf8"), existsSync(join(copy, "docs/new.md")), existsSync(join(copy, "docs/old.md"))];
    const head = tree();
    moveTo(edits.mergeBase);
    const base = tree();
    moveTo(edited);
    return { copy, head, base, again: tree() };
  });
  assert.deepEqual(seen.head, ["two\n", true, false]);
  assert.deepEqual(seen.base, ["one\n", false, true]);
  assert.deepEqual(seen.again, seen.head);
  assert.equal(existsSync(seen.copy), false);
});

test("a repair round without git is answered from the harness's snapshot", async (t) => {
  const repo = checkout(t);
  const held = process.env.RMD_CENSUS_SNAPSHOT;
  const path = join(repo.dir, "snapshot.json");
  const basePaths = Object.keys(BASE).filter((file) => /^(?:src|scripts|test)\//.test(file));
  writeFileSync(path, JSON.stringify({ version: 1, root: repo.dir, mergeBase: "f".repeat(40), headPaths: basePaths, basePaths,
    baseBlobs: Object.fromEntries(basePaths.map((file) => [file, BASE[file]])), mainBlobs: {} }));
  write(repo.dir, { [ADDED]: "export {};\n" });
  process.env.RMD_CENSUS_SNAPSHOT = path;
  try {
    const edits = readEdits(repo.dir, "main");
    assert.deepEqual([edits.mergeBase, edits.changed], ["f".repeat(40), [ADDED]]);
    const suites = { ...named("census suites"), needs: "package.json" };
    assert.equal((await ask(repo, [suites])).code, 0, "a tree without the reach suite has nothing to run");
    const reach = "test/the-affected-suite-reach-ratchet.test.ts";
    write(repo.dir, { [reach]: 'import { test } from "node:test";\ntest("held", () => { if (!process.env.RMD_CENSUS_SNAPSHOT) throw new Error("no snapshot"); });\n' });
    assert.equal((await ask(repo, [suites])).code, 0);
    write(repo.dir, { [reach]: 'import { test } from "node:test";\ntest("red", () => { throw new Error("red"); });\n' });
    assert.match((await ask(repo, [suites])).lines.join("\n"), /census-suite: test\/the-affected-suite-reach-ratchet\.test\.ts fails/);
  } finally {
    if (held === undefined) delete process.env.RMD_CENSUS_SNAPSHOT;
    else process.env.RMD_CENSUS_SNAPSHOT = held;
  }
});

test("a new test outside its computed folder is a remark, because a record may declare that path", async () => {
  const placement = named("test placement");
  const place = (...added: string[]) => Promise.resolve(placement.run({ root: REPO_ROOT, changed: added, readBase: () => null, readHead: () => "" } as never)) as Promise<Result>;
  const outside = "test/prompt-render.test.ts";
  const answer = await place(outside);
  assert.equal(answer.status, "passed");
  assert.match(answer.note!, /^test\/prompt-render\.test\.ts belongs in test\/.+\/ unless your task record names its path$/);
  assert.match(report({ changed: [outside], results: [{ ...answer, name: placement.name }] }).lines[0]!, /OK, 1 checks passed.*; test\/prompt-render\.test\.ts belongs in/);
  await assert.rejects(place("test/zz-check-edits-placement-fixture.test.ts"), /zz-check-edits-placement-fixture\.test\.ts does not exist/);
});

const TASK = { id: "W1-T1", title: "a change", repo: "remudero", type: "implement", risk: "low", depends_on: [], verify: "auto", status: "queued", attempts: 0,
  acceptance: [] } as never;
const OLD = ["npm run --silent comment-load-signal", "npm run --silent source-size-ratchet", "rmd census-membership", "census-precheck.mjs --counts-only"];

test("W1-T20810: the build and repair instructions name the one command", () => {
  const evidence = { ciFailures: [{ name: "typecheck", logTail: "red" }] };
  const repair = (harnessCommits: boolean, censusSnapshotPath?: string) => renderFixPrompt({ task: TASK, round: 1, branch: "run-W1-T1-1", evidence, harnessCommits, censusSnapshotPath });
  for (const [name, text] of Object.entries({
    "a build the harness commits for": renderImplementPrompt(TASK, "", "RUN-1", "", "", "", "", true),
    "a build that commits for itself": renderImplementPrompt(TASK, "", "RUN-1"),
    "a build after a compaction": renderAnchorBlock(TASK, "RUN-1"),
    "a repair that commits for itself": repair(false),
    "a repair with a harness snapshot": repair(true, "/state/snapshot.json"),
  })) {
    assert.ok(text.includes(CHECK_EDITS_COMMAND), name);
    for (const old of OLD) assert.ok(!text.includes(old), `${name} still names ${old}`);
  }
  assert.ok(repair(true, "/state/snapshot.json").includes(`RMD_CENSUS_SNAPSHOT='/state/snapshot.json' ${CHECK_EDITS_COMMAND}`));
  assert.ok(!repair(true).includes(CHECK_EDITS_COMMAND), "a worker with neither a shell nor a snapshot is not told to run it");

  // The three totals that may never be recorded stay in every text, and a repository without the script keeps its own.
  const [kept] = [ratchetContractLines({ oneCommand: true }), ratchetContractLines()].map((lines) => lines.filter((line) => /negative-reachability|source-text|fixture-copy/.test(line)));
  assert.ok(kept!.length > 0);
  assert.equal(hasCheckEdits("another"), false);
  assert.deepEqual(outputContractLines("D", false, "pointer", undefined, "another"), outputContractLines("D"));
  for (const old of OLD.slice(0, 3)) assert.ok(outputContractLines("D").join("\n").includes(old));
  assert.ok(existsSync(join(REPO_ROOT, CHECK_EDITS_COMMAND.split(" ")[1]!)));
});

test("W1-T20810: run as a command it answers with its exit code, and a tree it cannot compare is not a pass", (t) => {
  const { dir } = gitRepo({ scope: t });
  const ran = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "check-edits.mjs"), "--root", dir, "--base", "no-such-base"], { encoding: "utf8" });
  assert.equal(ran.status, 2, ran.stderr);
  assert.match(ran.stdout, /^check-edits: NOT MEASURED, which is not a pass: /);
});

test("W1-T20810: the check before a pull request still runs every step", () => {
  const gate = FAST_GATE_STEPS.map((step) => step.script);
  for (const script of ["census-precheck", "comment-load-signal", "source-size-signal", ...CENSUS_ADMITTED_MEMBERS.map((member) => member.script)]) {
    assert.ok(gate.includes(script), `${script} left the check before a pull request: ${gate.join(", ")}`);
  }
  const hosted = [...CI_PARITY_TABLE, ...PR_WORKFLOW_PARITY_TABLE].map((entry) => entry.job);
  // `ci` is the job that runs the typecheck and the test tiers.
  for (const job of ["ci", "coverage-session-blanking"]) assert.ok(hosted.includes(job), `${job} left the hosted checks: ${hosted.join(", ")}`);
  assert.ok(!gate.includes("check-edits") && !hosted.includes("check-edits"), "the worker's command stands in for none of them");
});
