// @census-reads: scripts/ src/lib/ test/helpers/ test/setup/ test/ci/census-parent-budget.test.ts — the census script and what it imports, the fixture helpers, itself.
/**
 * A CENSUS RUN TOLD ITS PARENT'S BUDGET DEFERS ONLY A SUITE IT NEVER STARTED — W1-T10948.
 *
 * Each case runs census-precheck over a small repository whose suites sit at paths the real trigger table names, so
 * the suites start through the same join, child and judge as before a push. No case reads the host's home.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import * as precheck from "#scripts/census-precheck.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import * as budget from "#scripts/lib/census-parent-budget.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { authorCensusPrecheckArgs, censusDeferredSuites } from "#scripts/preflight-author.mjs";
import { isRuleSuitePath } from "#src/lib/rule-suites.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SELF = "test/ci/census-parent-budget.test.ts";
/** Two more suites the trigger table joins when their own file changes, then the one every diff joins and the one a
 *  changed rule suite joins. */
const ROOT_IGNORE = "test/rules/the-root-scratch-ignore-stays-root-only.test.ts";
const BASENAMES = "test/every-test-basename-is-unique.test.ts";
const SKILLS = "test/rules/every-applies-to-skill-is-selectable-and-bounded.test.ts";
const PARITY = "test/every-ci-census-is-asked-before-the-push.test.ts";
const BACKSTOP_MS = 120_000;
const RESERVE_MS = budget.CENSUS_PARENT_RESERVE_MS as number;

/** A suite that logs its own start and end, with the runner process that owns it, around `body`. */
const suite = (body: string) => `import { appendFileSync } from "node:fs";
import { test } from "node:test";
const log = (what) => appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ what, file: process.argv[1], runner: process.ppid }) + "\\n");
log("start");
process.on("exit", () => log("end"));
test("first", async () => {});
${body}
`;
const PASS = suite("");
const FAIL = suite('test("second", () => { throw new Error("a real failure"); });');
const EXITS_EARLY = suite('test("second", () => process.exit(0));\ntest("never run", () => { throw new Error("unreached"); });');
const HANGS = suite('test("second", () => new Promise((resolve) => setTimeout(resolve, 60_000)));');

type Event = { what: "start" | "end"; file: string; runner: number };

/** A repository whose main passes every suite and whose branch changes each one to `suites[path]`. */
function world(t: TestContext, suites: Record<string, string>, joined = [SKILLS, PARITY]) {
  const repo = gitRepo({ kind: "w1-t10948-census", scope: t });
  const scratch = ownedFixtureDir(t, "w1-t10948-census-tmp").dir;
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  for (const path of [...joined, ...Object.keys(suites)]) write(path, `${PASS}// the base\n`);
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "the base");
  repo.git("switch", "--quiet", "-c", "work");
  for (const [path, text] of Object.entries(suites)) write(path, text);
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "the change");
  const log = join(scratch, "events.ndjson");
  const env = { PATH: process.env.PATH, HOME: join(scratch, "home"), TMPDIR: scratch, FIXTURE_LOG: log, NODE_V8_COVERAGE: "" };
  mkdirSync(env.HOME);
  const events = (): Event[] => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Event) : [];
  /** Head runs only: a merge-base run executes the same path under another root. */
  const started = () => events().filter((event) => event.what === "start" && event.file.startsWith(repo.dir))
    .map((event) => event.file.slice(repo.dir.length + 1));
  return { dir: repo.dir, env, events, started };
}

/** The real command an author preflight starts, over the fixture. */
function cli(fixture: ReturnType<typeof world>, budgetMs: string) {
  const args = [join(REPO_ROOT, "scripts/census-precheck.mjs"), "--root", fixture.dir, "--base", "main", "--parent-budget-ms", budgetMs];
  return spawnSync(process.execPath, args, { cwd: REPO_ROOT, encoding: "utf8", env: fixture.env, timeout: 240_000, maxBuffer: 1 << 24 });
}

/** The same main with a clock the case moves: `cost` is what each real suite child is said to have taken. */
function timed(t: TestContext, fixture: ReturnType<typeof world>, budgetMs: number, cost: (root: string, file: string) => number, childMs: (file: string) => number | undefined = () => undefined) {
  let clock = 0;
  const lines = { out: [] as string[], err: [] as string[] };
  const mocks = [t.mock.method(console, "log", (...a: unknown[]) => void lines.out.push(a.join(" "))),
    t.mock.method(console, "error", (...a: unknown[]) => void lines.err.push(a.join(" ")))];
  const saved = Object.fromEntries(Object.keys(fixture.env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, fixture.env);
  try {
    const status = precheck.main(["--root", fixture.dir, "--base", "main", "--parent-budget-ms", String(budgetMs)], {
      now: () => clock,
      runSuites: (options: { root: string; files: string[] }) => {
        assert.equal(options.files.length, 1, "under a budget each suite has its own child");
        clock += cost(options.root, options.files[0]!);
        const timeoutMs = childMs(options.files[0]!);
        return precheck.runCensusSuitesViaChild({ ...options, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
      },
    }) as number;
    return { status, stdout: lines.out.join("\n"), stderr: lines.err.join("\n") };
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const mock of mocks) mock.mock.restore();
  }
}

test("W1-T10948: the budgeted census retains native completeness judgment and serial child ownership", async (t) => {
  await t.test("with room for every suite, a failure and an early exit 0 are both refused, one owned child at a time", (t) => {
    const fixture = world(t, { [SELF]: EXITS_EARLY, [ROOT_IGNORE]: FAIL, [BASENAMES]: PASS });
    const run = cli(fixture, "3600000");
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, new RegExp(`census-suite: ${SELF} fails`), "a suite that exits 0 before its summary is failed, not passed");
    assert.match(run.stderr, new RegExp(`census-suite: ${ROOT_IGNORE} fails`));
    assert.doesNotMatch(run.stderr, new RegExp(`census-suite: (?:${BASENAMES}|${SKILLS}|${PARITY}) fails`));
    assert.doesNotMatch(run.stdout + run.stderr, /PARTIAL|census-deferred|NOT MEASURED/);
    assert.deepEqual(fixture.started().sort(), [SELF, ROOT_IGNORE, BASENAMES, SKILLS, PARITY].sort(), "each suite started once at the head");
    const events = fixture.events();
    assert.equal(events.length % 2, 0);
    for (let i = 0; i < events.length; i += 2) {
      assert.deepEqual([events[i]!.what, events[i + 1]!.what], ["start", "end"], "no child starts before the last one ended");
      assert.equal(events[i]!.file, events[i + 1]!.file);
    }
    const runners = events.filter((event) => event.what === "start").map((event) => event.runner);
    assert.equal(new Set(runners).size, runners.length, "no two suites share a runner process");
  });

  await t.test("with no room, no suite starts and the exit is 2 with each one named", (t) => {
    const fixture = world(t, { [SELF]: FAIL });
    const run = cli(fixture, "1000");
    assert.equal(run.status, 2, run.stderr);
    assert.deepEqual(fixture.events(), [], "nothing started");
    assert.match(run.stderr, /^census-precheck: census suites PARTIAL \(over capacity\) - 3 suite\(s\) not started/m);
    assert.doesNotMatch(run.stdout, /census-precheck: OK/);
    assert.deepEqual(censusDeferredSuites(run)?.sort(), [SELF, SKILLS, PARITY].sort(), "the author reads the same suites");
    for (const broken of [{ status: 0 }, { signal: "SIGTERM" }, { error: new Error("lost") }, { outputComplete: false }, { stdout: "" }]) {
      assert.equal(censusDeferredSuites({ ...run, signal: null, ...broken }), undefined, JSON.stringify(broken));
    }
  });

  await t.test("a suite that ran keeps its pass while only the unstarted ones are deferred", (t) => {
    const fixture = world(t, { [SELF]: PASS, [ROOT_IGNORE]: PASS });
    const run = timed(t, fixture, RESERVE_MS + BACKSTOP_MS, () => 1);
    assert.equal(run.status, 2, run.stderr);
    assert.equal(fixture.started().length, 1);
    const deferred = censusDeferredSuites({ ...run, signal: null }) as string[];
    assert.deepEqual([...fixture.started(), ...deferred].sort(), [SELF, ROOT_IGNORE, SKILLS, PARITY].sort(), "each suite either ran or is named");
  });

  await t.test("a failed suite is refused beside deferred ones, and is never deferred for want of a merge-base run", (t) => {
    const all = { [SELF]: FAIL, [ROOT_IGNORE]: FAIL };
    // The first failing suite and its merge-base run fit; then the time is gone.
    const caused = world(t, all);
    const base = (root: string) => root !== caused.dir;
    const refused = timed(t, caused, RESERVE_MS + 4 * BACKSTOP_MS, (root) => (base(root) ? 4 * BACKSTOP_MS : 1));
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /census-suite: \S+ fails/);
    assert.match(refused.stderr, /PARTIAL \(over capacity\) - /);
    assert.equal(censusDeferredSuites({ ...refused, signal: null }), undefined, "a refused run is not a deferral");

    const unattributed = world(t, all);
    let failingRan = false;
    const lost = timed(t, unattributed, RESERVE_MS + 3 * BACKSTOP_MS, (_root, file) => {
      if (file === SKILLS || file === PARITY || failingRan) return 0;
      failingRan = true;
      return 3 * BACKSTOP_MS;
    });
    assert.equal(lost.status, 2, lost.stderr);
    assert.match(lost.stderr, /census suites NOT MEASURED - .* failed at the head, and the parent's budget has 0 ms left/);
    assert.equal(censusDeferredSuites({ ...lost, signal: null }), undefined, "a failure nothing attributed refuses the author");
  });

  await t.test("a suite stopped at its time bound, or whose file is not there, stays not measured beside a deferred one", (t) => {
    const hung = (file: string) => file === SELF || file === ROOT_IGNORE;
    const fixture = world(t, { [SELF]: HANGS, [ROOT_IGNORE]: HANGS });
    const run = timed(t, fixture, RESERVE_MS + 2 * BACKSTOP_MS, (_root, file) => (hung(file) ? 2 * BACKSTOP_MS : 0), (file) => (hung(file) ? 4_000 : undefined));
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /census suites NOT MEASURED - .*exceeded 4000 ms/);
    assert.match(run.stderr, /PARTIAL \(over capacity\) - /);
    assert.equal(censusDeferredSuites({ ...run, signal: null }), undefined);

    const ghost = timed(t, world(t, { [SELF]: PASS }, [SKILLS]), RESERVE_MS + BACKSTOP_MS, (_root, file) => (file === PARITY ? 1 : 0));
    assert.equal(ghost.status, 2, ghost.stderr);
    assert.match(ghost.stderr, /census suites NOT MEASURED - /, "a path with no file is not a pass");
    assert.match(ghost.stderr, new RegExp(`not started .*${SELF}`));
    assert.equal(censusDeferredSuites({ ...ghost, signal: null }), undefined);
  });
});

test("W1-T10948: a reader reserves every child it may start, and a suite reserves its own bound", () => {
  const policy = { floorMs: 1_000, multiple: 4, remeasureMargin: 1.1 };
  assert.equal(precheck.censusSuiteReserveMs(["test/a.test.ts"], { readerRuntimePolicy: policy }), 4 * BACKSTOP_MS);
  assert.equal(precheck.censusSuiteReserveMs(["test/a.test.ts"], { timeoutMs: 7_000 }), 7_000);
  assert.equal(precheck.censusSuiteReserveMs(["test/a.test.ts"]), BACKSTOP_MS);
});

test("W1-T10948: the budget argument is a whole number of milliseconds, and only a full checkout run takes it", (t) => {
  assert.equal(budget.parseParentBudgetMs(undefined), undefined);
  assert.equal(budget.parseParentBudgetMs("1"), 1);
  for (const bad of ["", "0", "-5", "1.5", "1e3", "abc", "2147483648"]) assert.throws(() => budget.parseParentBudgetMs(bad), /--parent-budget-ms must be/, bad);
  const errors: string[] = [];
  const mock = t.mock.method(console, "error", (...a: unknown[]) => void errors.push(a.join(" ")));
  try {
    assert.equal(precheck.main(["--parent-budget-ms", "soon"]), 2);
    assert.equal(precheck.main(["--parent-budget-ms", "1000", "--counts-only"]), 2);
    const missing = { error: new Error("no such module") };
    assert.throws(() => precheck.parentBudgetFor("1000", undefined, missing), /could not be loaded: no such module/, "a budget is never dropped in silence");
    assert.equal(precheck.parentBudgetFor(undefined, undefined, missing), undefined);
    assert.equal(budget.readCensusDeferred("census-deferred: {broken"), undefined);
    assert.equal(budget.readCensusDeferred('census-deferred: {"suites":[]}'), undefined);
  } finally {
    mock.mock.restore();
  }
  assert.match(errors.join("\n"), /could not measure — --parent-budget-ms must be[\s\S]*bounds census suites[\s\S]*census-deferred line unreadable/);
  const real = budget.censusParentBudget(60_000 + RESERVE_MS);
  assert.ok(real.remainingMs() < 60_000, "the default clock counts from this process's start");
  // The author gives the number to the full pass and to nothing else.
  assert.deepEqual(authorCensusPrecheckArgs("/r", "abc", false, 5_000).slice(1), ["--base", "abc", "--skip-when-unread", "--parent-budget-ms", "5000"]);
  assert.deepEqual(authorCensusPrecheckArgs("/r", "abc", true, 5_000).slice(1), ["--base", "abc", "--counts-only"]);
});

test("W1-T10948: this suite is a registered census that a push runs for the files it proves", () => {
  const row = (precheck.PRECHECK_PATH_TRIGGERED_SUITES as { testFile: string; trigger: (input: object) => boolean }[]).find((entry) => entry.testFile === SELF);
  assert.ok(row, "the trigger table names this suite");
  assert.ok(Object.hasOwn(precheck.PRECHECK_PARITY, SELF), "and the parity table asks it");
  for (const path of ["scripts/census-precheck.mjs", "scripts/lib/census-parent-budget.mjs", SELF]) assert.equal(row!.trigger({ changed: [path] }), true, path);
  assert.equal(row!.trigger({ changed: ["src/lib/other.ts"] }), false);
  assert.equal(isRuleSuitePath(SELF, readFileSync(join(REPO_ROOT, SELF), "utf8")), true, "CI's rule-checks runs it as well: it is no exclusion");
});
