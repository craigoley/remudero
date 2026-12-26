/**
 * W1-T17061: the counts-only precheck, which is what the light pre-open gate runs, counts the suites that import the
 * task runner with the reach ratchet's own counter. Every case is a real git branch over a real main, and the counter is
 * the production child. The runner's name is assembled below, so this suite is not read as one of its importers.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import { measureReach, REACH_CODE_RE } from "#scripts/affected-reach-count.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import * as census from "#scripts/census-precheck.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Tree = Record<string, string | null>;

const RUNNER = ["run", "task"].join("-");
const BASELINE = "scripts/affected-reach-baseline.json";
const RATCHET = "test/the-affected-suite-reach-ratchet.test.ts";
const NEW = "test/fix-lane/a-new-suite.test.ts";
const HELD = "test/held.test.ts";
/** A suite as a build writes one: it asserts on what it imported. */
const suite = (imports: string) => `import assert from "node:assert/strict";\nimport { test } from "node:test";\n${imports}\n` +
  'test("the module loads", () => { assert.equal(typeof process.version, "string"); });\n';
const importer = (specifier = `#src/${RUNNER}.js`) => suite(`import { boot } from "${specifier}";`);
/** The record scripts/affected-reach-baseline.json holds: the three ceilings, the resolution and the importer paths. */
const record = (importers: string[], importerCount = importers.length) =>
  JSON.stringify({ importerCount, largestScc: 85, medianReachPercent: 100, resolution: "package-imports", importers }, null, 2) + "\n";

/** A main at its recorded ceiling of two importers, with the files the static counts read beside them. */
const MAIN: Tree = {
  "package.json": JSON.stringify({ name: "fixture", type: "module", imports: { "#src/*": "./src/*", "#scripts/*": "./scripts/*", "#test/*": "./test/*" } }),
  "src/lib/rule-suites.ts": [
    "export const CENSUS_POPULATION = [];", "export const RETAINED_RULE_SUITES = [];",
    "export const RULE_SUITE_NAME_RE = /census|ratchet|baseline/;", 'export const RULE_SUITE_DIR = "test/rules/";',
  ].join("\n") + "\n",
  "src/lib/leaf.ts": "export const leaf = 1;\n",
  [`src/${RUNNER}.ts`]: 'export { leaf as boot } from "#src/lib/leaf.js";\n',
  "test/first.test.ts": importer(`../src/${RUNNER}.js`),
  [HELD]: importer(),
  "test/leaf.test.ts": suite('import { leaf } from "#src/lib/leaf.js";'),
  [BASELINE]: record(["test/first.test.ts", HELD]),
};

/** main holding `MAIN` with `seed` over it, and a branch cut from it with `change` committed; `later` is what main
 *  lands after the branch was cut. A null text deletes the file; `link` is a path main tracks as a link to a directory. */
function branch(t: TestContext, change: Tree, { seed = {}, later = {}, link }: { seed?: Tree; later?: Tree; link?: string } = {}) {
  const repo = gitRepo({ kind: "light-gate-importer", seedCommit: false });
  t.after(() => repo.cleanup());
  const commit = (tree: Tree, message: string) => {
    for (const [path, text] of Object.entries(tree)) {
      if (text === null) repo.git("rm", "-q", "--", path);
      else {
        mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
        writeFileSync(join(repo.dir, path), text);
        repo.git("add", "--", path);
      }
    }
    repo.git("commit", "-q", "--allow-empty", "-m", message);
  };
  if (link !== undefined) {
    mkdirSync(dirname(join(repo.dir, link)), { recursive: true });
    symlinkSync(".", join(repo.dir, link));
    repo.git("add", "--", link);
  }
  commit({ ...MAIN, ...seed }, "main");
  repo.git("switch", "-q", "-c", "work");
  commit(change, "the build");
  repo.git("switch", "-q", "main");
  commit(later, "main moves on");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("switch", "-q", "work");
  return repo;
}

/** `node scripts/census-precheck.mjs`, as the light pre-open gate and the author preflight start it: plain node. */
function precheck(root: string, env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/census-precheck.mjs"), "--base", "origin/main", "--counts-only", "--root", root],
    { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, [census.CENSUS_SNAPSHOT_ENV]: "", NODE_TEST_CONTEXT: undefined, ...env } });
  assert.ifError(result.error);
  return result;
}

/** The same pass in this process, with every seam that starts a suite or the instrument child set to throw. */
function counts(t: TestContext, root: string) {
  const neverStarted = (what: string) => () => { throw new Error(`${what} must not start`); };
  const out = t.mock.method(console, "log", () => {});
  const err = t.mock.method(console, "error", () => {});
  const status = census.main(["--base", "origin/main", "--counts-only", "--root", root], { measure: neverStarted("the instrument child"),
    admitted: neverStarted("the census roster"), runSuites: neverStarted("a census suite") } as never);
  const text = (m: typeof out) => m.mock.calls.map((c) => (c.arguments as unknown[]).join(" ")).join("\n");
  const read = { status, stdout: text(out), stderr: text(err) };
  out.mock.restore();
  err.mock.restore();
  return read;
}

const row = (read: { stderr: string }) => read.stderr.split("\n").find((line) => line.startsWith("  affected-reach: ")) ?? "";

/** What the ratchet counts on the tree checked out in `repo`: its own counter over the tracked code files. */
function ratchetCount(repo: ReturnType<typeof gitRepo>) {
  const paths = repo.git("ls-tree", "-r", "--name-only", "HEAD").split("\n").filter((p) => REACH_CODE_RE.test(p));
  const actual = measureReach(new Map(paths.map((p) => [p, readFileSync(join(repo.dir, p), "utf8")])), { root: repo.dir }) as { importerCount: number };
  return { count: actual.importerCount, ceiling: JSON.parse(readFileSync(join(repo.dir, BASELINE), "utf8")).importerCount as number };
}

test("W1-T17061 criterion 1: the counts-only precheck refuses a build whose new suite takes the importer count over the ceiling, and starts no suite", (t) => {
  const grown = branch(t, { [NEW]: importer() });
  // The command the gate runs, in its own process.
  const gate = precheck(grown.dir);
  assert.equal(gate.status, 1, gate.stdout + gate.stderr);
  assert.match(gate.stderr, /^census-precheck: this branch grows 1 census count\(s\) CI will refuse:\n {2}affected-reach: importerCount 3 > ceiling 2: /);
  // In process, where a started suite would throw.
  const refused = counts(t, grown.dir);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.equal(row(refused), row(gate));

  // Control: the same suite importing the defining module is the repair, and it passes.
  const repaired = counts(t, branch(t, { [NEW]: suite('import { leaf } from "#src/lib/leaf.js";') }).dir);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.match(repaired.stdout, /census-precheck: counts OK — 1 changed file\(s\)/);

  // Control: with room under the ceiling the same new importer is counted and passes.
  const roomy = counts(t, branch(t, { [NEW]: importer() }, { seed: { [BASELINE]: record(["test/first.test.ts", HELD], 3) } }).dir);
  assert.equal(roomy.status, 0, roomy.stderr);
});

test("W1-T17061 criterion 2: the refusal names only the suites this branch made importers and the repair, never a baseline row", (t) => {
  // main's record is stale: it never listed HELD, so the ratchet's own message would name HELD as new too. The branch
  // edits HELD without adding an import, moves first.test.ts, turns leaf.test.ts into an importer and adds a suite.
  const repo = branch(t, { [NEW]: importer(`../../src/${RUNNER}.js`), [HELD]: `${importer()}// edited\n`,
    "test/leaf.test.ts": importer(), "test/first.test.ts": null, "test/sweep/first.test.ts": importer(`../../src/${RUNNER}.js`) },
  { seed: { [BASELINE]: record(["test/first.test.ts"], 2) } });
  const refused = counts(t, repo.dir);
  assert.equal(refused.status, 1, refused.stdout);
  const line = row(refused);
  assert.deepEqual(line.match(/test\/\S+\.test\.ts/g), [NEW, "test/leaf.test.ts"], line);
  assert.match(line, /importerCount 4 > ceiling 2/);
  assert.match(line, /import the function from the module that defines it/);
  assert.match(line, /the ceiling can only fall/);

  // The two patterns the fix lane reads a refusal with (censusPushRefusal): a row it can name, and no file offered.
  assert.match(line, /^\s+[a-z][\w-]*: /);
  assert.doesNotMatch(line, /\bor record .* in (\S+)$/);
  assert.ok(!refused.stderr.includes(BASELINE), refused.stderr);
  // The full pass asks the ratchet suite itself; its row offers no baseline either.
  const { remedy } = (census.PRECHECK_TRIGGERED_SUITES as { testFile: string; remedy: string }[]).find((m) => m.testFile === RATCHET)!;
  assert.match(remedy, /import the module the suite tests/);
  assert.ok(!remedy.includes("baseline"), remedy);
});

test("the importer refusal names the shared helper for a function the task runner itself defines, and that repair passes", (t) => {
  const helper = census.RUN_TASK_TEST_HELPER as string;
  const helperPath = helper.replace(/^#/, "").replace(/\.js$/, ".ts");
  assert.match(readFileSync(join(REPO_ROOT, helperPath), "utf8"), new RegExp(`^export \\* from "[./]+src/${RUNNER}\\.js";$`, "m"),
    "the helper must hand out everything the runner exports, or the advice is a dead end");
  assert.ok(row(counts(t, branch(t, { [NEW]: importer() }).dir)).includes(`src/${RUNNER}.ts itself, from ${helper};`));
  const { remedy } = (census.PRECHECK_TRIGGERED_SUITES as { testFile: string; remedy: string }[]).find((m) => m.testFile === RATCHET)!;
  assert.ok(remedy.includes(helper), remedy);

  // Following it passes at the ceiling that refused the direct import.
  const seed = { [helperPath]: `export * from "../../src/${RUNNER}.js";\n` };
  assert.equal(counts(t, branch(t, { [NEW]: importer() }, { seed }).dir).status, 1);
  const repaired = counts(t, branch(t, { [NEW]: importer(helper) }, { seed }).dir);
  assert.equal(repaired.status, 0, repaired.stderr);
});

test("W1-T17061 criterion 3: a branch that makes no suite a new importer does not read the tree for this count", (t) => {
  // A code path main tracks that cannot be read as a file: a count that reads the tree fails on it, so a read shows.
  const seeded = (change: Tree) => branch(t, change, { link: "bin/unreadable.mjs" }).dir;
  const control = counts(t, seeded({ [NEW]: importer() }));
  assert.equal(control.status, 2, control.stdout + control.stderr);
  assert.match(control.stderr, /affected-reach count NOT MEASURED - .*EISDIR/, "control: a new importer does read the tree");

  const quiet: Record<string, Tree> = {
    "an edit to a suite that already imports it": { [HELD]: `${importer()}// edited\n` },
    "a new suite that imports another module": { [NEW]: suite('import { leaf } from "#src/lib/leaf.js";') },
    "an importer moved to another folder": { [HELD]: null, "test/sweep/held.test.ts": importer(`../../src/${RUNNER}.js`) },
    "an importer renamed in place": { [HELD]: null, "test/held-under-a-new-name.test.ts": importer() },
    "an importer removed": { [HELD]: null },
    "a new suite that names it only in a comment": { [NEW]: suite(`// import { boot } from "#src/${RUNNER}.js";`) },
    "a source change": { "src/lib/leaf.ts": "export const leaf = 2;\n" },
  };
  for (const [what, change] of Object.entries(quiet)) {
    const read = counts(t, seeded(change));
    assert.equal(read.status, 0, `${what}: ${read.stderr}`);
    assert.match(read.stdout, /counts OK/, what);
  }

  // Without a suite that newly names the module, not even the counter starts.
  const texts: Tree = { [HELD]: `${importer()}// edited\n` };
  assert.deepEqual(census.runTaskImporterCount({ root: "/nowhere", changed: [HELD], readHead: (p: string) => texts[p] ?? null,
    readBase: (p: string) => MAIN[p] ?? null, run: () => { throw new Error("the counter must not start"); } }), { violations: [], unmeasured: null });
});

test("W1-T17061 criterion 4: the counts pass refuses a new importer exactly when the reach ratchet's counter puts the count over the ceiling", (t) => {
  const other = suite(`import { boot } from "#src/${RUNNER}.js";\n\nconst started = boot;`);
  const forms: Record<string, [Tree, "over" | "within"]> = {
    "a package-imports alias": [{ [NEW]: importer() }, "over"],
    "a relative import": [{ [NEW]: importer(`../../src/${RUNNER}.js`) }, "over"],
    "a side-effect import": [{ [NEW]: suite(`import "#src/${RUNNER}.js";`) }, "over"],
    "a dynamic import": [{ [NEW]: suite(`const load = () => import(\n  /* late */ "../../src/${RUNNER}.js");`) }, "over"],
    "a re-export": [{ [NEW]: suite(`export { boot } from "#src/${RUNNER}.js";`) }, "over"],
    "a multi-line import of an existing suite": [{ "test/leaf.test.ts": suite(`import {\n  boot,\n} from "#src/${RUNNER}.js";`) }, "over"],
    "an import taken out of a comment": [{ "test/leaf.test.ts": suite(`import { boot } from "#src/${RUNNER}.js";`) }, "over"],
    "an importer added while another is removed": [{ [NEW]: other, [HELD]: null }, "within"],
    "an importer added while another stops importing": [{ [NEW]: importer(), [HELD]: suite('import { leaf } from "#src/lib/leaf.js";') }, "within"],
    "an importer swapped under a ceiling this branch lowered": [{ [NEW]: other, [HELD]: null, [BASELINE]: record(["test/first.test.ts"]) }, "over"],
    "a commented-out import": [{ [NEW]: suite(`/*\nimport { boot } from "#src/${RUNNER}.js";\n*/`) }, "within"],
    "a path read as text": [{ [NEW]: suite(`const path = "src/${RUNNER}.ts";`) }, "within"],
    "a relative path that resolves elsewhere": [{ [NEW]: importer(`../src/${RUNNER}.js`) }, "within"],
  };
  const commented = { "test/leaf.test.ts": suite(`/*\nimport { boot } from "#src/${RUNNER}.js";\n*/`) };
  for (const [what, [change, expected]] of Object.entries(forms)) {
    const repo = branch(t, change, { seed: what.includes("comment") ? commented : {} });
    const { count, ceiling } = ratchetCount(repo);
    assert.equal(count > ceiling ? "over" : "within", expected, `${what}: the ratchet counts ${count} against ${ceiling}`);
    const read = counts(t, repo.dir);
    assert.equal(read.status, expected === "over" ? 1 : 0, `${what}: ${read.stdout}${read.stderr}`);
    assert.equal(row(read).startsWith(`  affected-reach: importerCount ${count} > ceiling ${ceiling}: `), expected === "over", `${what}: ${read.stderr}`);
  }
});

test("W1-T17061 criterion 4: main moving after the branch was cut is counted as CI's merge counts it, not charged to the branch", (t) => {
  const onlyFirst = { [HELD]: suite('import { leaf } from "#src/lib/leaf.js";') };
  const merged = (repo: ReturnType<typeof gitRepo>) => {
    repo.git("merge", "-q", "--no-edit", "origin/main");
    const read = ratchetCount(repo);
    repo.git("reset", "-q", "--hard", "HEAD^1");
    return read;
  };
  // main dropped an importer and kept its ceiling: this tree alone reads 3 > 2, the merge reads 2.
  const freed = branch(t, { [NEW]: importer() }, { later: onlyFirst });
  assert.deepEqual([ratchetCount(freed).count, merged(freed)], [3, { count: 2, ceiling: 2 }]);
  assert.equal(counts(t, freed.dir).status, 0);
  const deleted = branch(t, { [NEW]: importer() }, { later: { [HELD]: null, "test/é.test.ts": suite("// é 🐾") } });
  assert.deepEqual(merged(deleted), { count: 2, ceiling: 2 });
  assert.equal(counts(t, deleted.dir).status, 0);

  // main dropped it and tightened its ceiling: the branch's own new importer is over, by one.
  const tightened = branch(t, { [NEW]: importer() }, { later: { ...onlyFirst, [BASELINE]: record(["test/first.test.ts"]) } });
  assert.deepEqual(merged(tightened), { count: 2, ceiling: 1 });
  const refused = counts(t, tightened.dir);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(row(refused), /importerCount 2 > ceiling 1: this branch makes test\/fix-lane\/a-new-suite\.test\.ts import/);

  // main is already over its own ceiling: a branch that adds no net importer is not refused for it, one that does is.
  const red = { seed: { [BASELINE]: record(["test/first.test.ts"]) } };
  assert.equal(counts(t, branch(t, { [NEW]: suite(`import * as runner from "#src/${RUNNER}.js";`), [HELD]: null }, red).dir).status, 0);
  assert.equal(counts(t, branch(t, { [NEW]: importer() }, red).dir).status, 1);
});

test("W1-T17061 criterion 1: a fix round's snapshot answers from the round's own tree with no git on PATH", (t) => {
  const repo = branch(t, { "src/lib/leaf.ts": "export const leaf = 2;\n" });
  const tracked = repo.git("ls-tree", "-r", "--name-only", "HEAD").split("\n");
  const texts = (ref: string, paths: string[]) => Object.fromEntries(paths.map((p) => [p, `${repo.git("show", `${ref}:${p}`)}\n`]));
  const base = repo.git("merge-base", "HEAD", "origin/main");
  const basePaths = repo.git("ls-tree", "-r", "--name-only", base).split("\n");
  // The harness's own snapshot shape (writeFixCensusSnapshot), written where it writes it.
  mkdirSync(join(repo.dir, "state"));
  const snapshot = join(mkdtempSync(join(repo.dir, "state", "rmd-census-")), "snapshot.json");
  writeFileSync(snapshot, JSON.stringify({ version: 1, root: repo.dir, headSha: repo.git("rev-parse", "HEAD"), mainSha: base, mergeBase: base,
    headPaths: tracked, basePaths, listedPaths: tracked, baseBlobs: { ...texts(base, basePaths), "package.json": MAIN["package.json"] },
    mainBlobs: texts(base, [BASELINE]), instrumentSurface: [], instrumentExclusions: {} }));
  const noGit = census.makeGitAbsentBin(dirname(process.execPath) + delimiter + "/usr/bin" + delimiter + "/bin") as { bin: string; cleanup: () => void };
  t.after(() => noGit.cleanup());
  const env = { [census.CENSUS_SNAPSHOT_ENV]: snapshot, PATH: noGit.bin };

  const before = precheck(repo.dir, env);
  assert.equal(before.status, 0, before.stdout + before.stderr);
  // The round saves an edit it has not committed, as a fix worker does.
  mkdirSync(dirname(join(repo.dir, NEW)), { recursive: true });
  writeFileSync(join(repo.dir, NEW), importer());
  const refused = precheck(repo.dir, env);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(row(refused), /importerCount 3 > ceiling 2: this branch makes test\/fix-lane\/a-new-suite\.test\.ts import/);
});

test("W1-T17061 criterion 1: a count that cannot be made is reported as not measured with its reason, neither a pass nor a refusal", (t) => {
  const log = join(mkdtempSync(join(tmpdir(), "rmd-importer-count-")), "steps.ndjson");
  t.after(() => rmSync(dirname(log), { recursive: true, force: true }));
  const repo = branch(t, { [NEW]: importer(), [BASELINE]: "{}\n" });
  const unread = precheck(repo.dir, { RMD_CENSUS_COUNTS_LOG: log });
  assert.equal(unread.status, 2, unread.stdout + unread.stderr);
  assert.match(unread.stderr, /^census-precheck: affected-reach count NOT MEASURED - .*affected-reach-baseline\.json records no importerCount on this branch$/m);
  assert.doesNotMatch(unread.stdout + unread.stderr, /counts OK|CI will refuse/);
  assert.throws(() => readFileSync(log, "utf8"), /ENOENT/, "no counts verdict is logged for a count that was not made");
  assert.match(counts(t, branch(t, { [NEW]: importer(), [BASELINE]: null }).dir).stderr, /NOT MEASURED - .*baseline\.json is missing on this branch/);

  // Beside a real refusal the branch is still refused, the reason follows the rows, and the refusal is logged.
  const both = precheck(branch(t, { [NEW]: importer(), [BASELINE]: "{}\n", "src/lib/leaf.ts": "export const leaf = Date.now();\n" }).dir, { RMD_CENSUS_COUNTS_LOG: log });
  assert.equal(both.status, 1, both.stderr);
  assert.match(both.stderr, /grows 1 census count\(s\) CI will refuse:\n {2}clock-signature: .*\ncensus-precheck: affected-reach count NOT MEASURED - /);
  assert.equal(JSON.parse(readFileSync(log, "utf8")).ok, false);

  // A counter child that never finishes, fails, or prints another shape is each a reason, never a count.
  const head: Tree = { ...MAIN, [NEW]: importer() };
  const asked = (result: Record<string, unknown>) => census.runTaskImporterCount({ root: repo.dir, changed: [NEW],
    readHead: (p: string) => head[p] ?? null, readBase: (p: string) => MAIN[p] ?? null, run: () => result }) as { violations: string[]; unmeasured: string | null };
  for (const [result, reason] of [
    [{ error: new Error("spawnSync node ETIMEDOUT") }, /the reach count child could not run to completion: spawnSync node ETIMEDOUT/],
    [{ status: null, signal: "SIGKILL" }, /the reach count child was ended by SIGKILL/],
    [{ status: 1, stderr: "" }, /the reach count child exited 1: no diagnostic/],
    [{ status: 0, stdout: "[]" }, /not one \{ importerCount, importers \} per tree/],
    [{ status: 0, stdout: "not json" }, /JSON/],
  ] as [Record<string, unknown>, RegExp][]) {
    const read = asked(result);
    assert.deepEqual(read.violations, []);
    assert.match(read.unmeasured ?? "", reason);
  }
  // A tree that records no ceiling on either side has no such ratchet: nothing is asked of it.
  assert.equal(counts(t, branch(t, { [NEW]: importer() }, { seed: { [BASELINE]: "{}\n" }, later: {} }).dir).status, 2);
  assert.deepEqual(census.runTaskImporterCount({ root: repo.dir, changed: [NEW], readHead: (p: string) => p === NEW ? importer() : null,
    readBase: () => null, run: () => { throw new Error("the counter must not start"); } }), { violations: [], unmeasured: null });
});
