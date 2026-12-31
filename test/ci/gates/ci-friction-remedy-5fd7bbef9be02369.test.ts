import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { censusRefusalRepairable } from "#src/lib/fix-census-retry.js";
// @ts-ignore executable census module has no declaration file.
import * as precheck from "#scripts/census-precheck.mjs";

const AUTO_RULE = "test/rules/the-open-dependency-alerts-stay-cleared.test.ts";
const NEW_RULE = "test/rules/a-new-dependency-lock-rule.test.ts";

// @source-text-subject: replay the worker declarations before the historical manual registration repair.
function unregisteredRuleRound(t: TestContext, rule = AUTO_RULE, registered = false) {
  const repo = gitRepo({ scope: t, kind: "automatic-rule-census" });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  const workerPath = "scripts/census-precheck.mjs";
  const source = readFileSync(join(REPO_ROOT, workerPath), "utf8");
  const worker = source.replace(/  \{ testFile: "test\/rules\/the-open-dependency-alerts-stay-cleared\.test\.ts",[\s\S]*?    remedy: [^\n]*\},\n/, "");
  assert.notEqual(worker, source, "remove the manual registration added after the missing-registration failure");
  write(workerPath, registered ? worker.replace("export const PRECHECK_PARITY = {",
    `export const PRECHECK_PARITY = {\n  "${rule}": { modeled: evaluateAdmittedCensusSuites },`) : worker);
  write("src/lib/rule-suites.ts", readFileSync(join(REPO_ROOT, "src/lib/rule-suites.ts"), "utf8"));
  const fillers = Array.from({ length: 20 }, (_, i) => `test/filler-${i}-census.test.ts`);
  for (const path of fillers) write(path, "");
  const baseline = [...fillers, ...Object.keys(precheck.PRECHECK_EXTRA_CI_CENSUSES)
    .filter((path) => !Object.hasOwn(precheck.PRECHECK_PARITY, path))];
  write(precheck.PRECHECK_PARITY_BASELINE, JSON.stringify({ ciOnly: baseline }));
  const seed = () => {
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "-m", "seed rule census population");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  };
  if (!registered) seed();
  // PR #22954's missing registration, reduced to the rule's dependency-lock predicate.
  write(rule, `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
test("dependency lock stays healthy", () => {
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const [major, minor, patch] = lock.packages["node_modules/minimatch"].version.split(".").map(Number);
  assert.ok(major > 11 || (major === 11 && (minor > 0 || patch >= 8)));
});\n`);
  write("package-lock.json", '{"packages":{"node_modules/minimatch":{"version":"11.0.8"}}}');
  if (registered) seed();
  repo.git("add", "--all");
  const calls: string[][] = [];
  return {
    unhealthy: () => write("package-lock.json", '{"packages":{"node_modules/minimatch":{"version":"11.0.7"}}}'),
    check: (countsOnly = false) => {
      const output: string[] = [];
      const log = console.log, error = console.error;
      const snapshot = process.env.RMD_CENSUS_SNAPSHOT;
      process.env.RMD_CENSUS_SNAPSHOT = "";
      console.log = console.error = (...args) => { output.push(args.join(" ")); };
      try {
        const status = precheck.main(["--root", repo.dir, countsOnly ? "--counts-only" : "--skip-when-unread"], {
          admitted: () => registered ? [{ testFile: rule, walks: [""], structural: true }] : [],
          runSuites: ({ root, files }: { root: string; files: string[] }) => {
            const target = files.filter((file) => file === rule);
            if (target.length === 0) return [];
            calls.push(target);
            return precheck.runCensusSuitesViaChild({ root, files: target });
          },
        });
        return { status, output: output.join("\n"), calls };
      } finally {
        console.log = log; console.error = error;
        if (snapshot === undefined) delete process.env.RMD_CENSUS_SNAPSHOT;
        else process.env.RMD_CENSUS_SNAPSHOT = snapshot;
      }
    },
  };
}

test("W1-T19829: check:test:test/every-ci-census-is-asked-before-the-push.test.ts is prevented, not retried", (t) => {
  for (const rule of [AUTO_RULE, NEW_RULE]) {
    const round = unregisteredRuleRound(t, rule);
    const counted = round.check(true);
    assert.equal(counted.status, 1, counted.output);
    assert.ok(counted.output.includes(`census-parity: ${rule} is a CI census nothing asks`), counted.output);
    assert.deepEqual(counted.calls, [], "counts-only cannot claim automatic execution when it starts no suite");
    const measured = round.check();
    assert.equal(measured.status, 0, measured.output);
    assert.deepEqual(measured.calls, [[rule]], "the newly discovered rule actually executes once before publication");
    assert.doesNotMatch(measured.output, /census-parity:|full pass SKIPPED/);
  }
});

test("W1-T19829: a failure the remedy does not heal still gets its fix round", (t) => {
  // A carried, registered rule must reach its unhealthy arm even without automatic discovery.
  const round = unregisteredRuleRound(t, NEW_RULE, true);
  round.unhealthy();
  const counted = round.check(true);
  assert.equal(counted.status, 0, counted.output);
  assert.deepEqual(counted.calls, [], "the fixture must clear counts before running suites");
  const measured = round.check();
  assert.equal(measured.status, 1, measured.output);
  assert.deepEqual(measured.calls, [[NEW_RULE], [NEW_RULE]], "the unhealthy head and healthy base both execute");
  assert.doesNotMatch(measured.output, /census-parity:|census suites NOT STARTED/);
  assert.ok(measured.output.includes(`census-suite: ${NEW_RULE} fails`), measured.output);
  const censuses = [...measured.output.matchAll(/^ {2}([a-z][\w-]*): /gm)].map((row) => row[1]!);
  assert.deepEqual(censuses, ["census-suite"]);
  assert.equal(censusRefusalRepairable({ censuses }, {
    harnessCommits: true, leftEdits: true, action: "commit",
  }), true);
});

test("a newly discovered failing rule is refused without an absent merge-base suite", (t) => {
  const round = unregisteredRuleRound(t, NEW_RULE);
  round.unhealthy();
  const measured = round.check();
  assert.equal(measured.status, 1, measured.output);
  assert.deepEqual(measured.calls, [[NEW_RULE]], "a new failing rule has no inherited base failure");
  assert.ok(measured.output.includes(`census-suite: ${NEW_RULE} fails`), measured.output);
});

// @source-text-subject: the worker's registration source is the input to the parity parser.
test("W1-T10798: a new CI census is refused until the worker registers it", async () => {
  const workerPath = join(REPO_ROOT, "scripts/census-precheck.mjs");
  const worker = await import(pathToFileURL(workerPath).href);
  const source = readFileSync(workerPath, "utf8");
  const added = "test/ci/gates/new-worker-census.test.ts";
  const changed = ["scripts/census-precheck.mjs"];
  const evaluate = (text: string): string[] => worker.censusParityViolations({
    changed,
    population: [added],
    readHead: (path: string) => path === "scripts/census-precheck.mjs" ? text : '{"ciOnly":[]}',
  });

  const refused = evaluate(source);
  assert.equal(refused.length, 1);
  assert.match(refused[0]!, /new-worker-census\.test\.ts.*model it in PRECHECK_PARITY/);

  const registered = source.replace("export const PRECHECK_PARITY = {",
    `export const PRECHECK_PARITY = {\n  "${added}": { modeled: () => [] },`);
  assert.notEqual(registered, source, "the fixture must modify the worker registration");
  assert.deepEqual(evaluate(registered), []);
  assert.throws(() => evaluate(source.replace("export const PRECHECK_EXTRA_CI_CENSUSES = {",
    "export const UNREADABLE_EXTRAS = {")), /worker PRECHECK_EXTRA_CI_CENSUSES declaration is not statically readable/);
});

// @source-text-subject: worker declarations are untrusted inputs to the precheck's static reader.
test("W1-T10798: check:test:test/every-ci-census-is-asked-before-the-push.test.ts is prevented, not retried — harness precheck population", async (t) => {
  const repo = gitRepo({ scope: t, kind: "managed-census-worker" });
  const workerPath = join(REPO_ROOT, "scripts/census-precheck.mjs");
  const worker = await import(pathToFileURL(workerPath).href);
  const source = readFileSync(workerPath, "utf8");
  const selectorSource = readFileSync(join(REPO_ROOT, "src/lib/rule-suites.ts"), "utf8");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  const fillers = Array.from({ length: 20 }, (_, i) => `test/filler-${i}-census.test.ts`);
  for (const path of fillers) write(path, "");
  const retained = "test/checkout-writers.test.ts";
  write(retained, "");
  write("src/lib/rule-suites.ts", selectorSource);
  const baselinePath = "scripts/census-precheck-parity-baseline.json";
  write(baselinePath, JSON.stringify({ ciOnly: [...fillers, retained,
    ...Object.keys(worker.PRECHECK_EXTRA_CI_CENSUSES).filter((path) => !Object.hasOwn(worker.PRECHECK_PARITY, path))] }));
  write("scripts/census-precheck.mjs", source);
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "-m", "seed census declarations");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const added = "test/worker-hidden.test.ts";
  write(added, "");
  repo.git("add", "--", added);
  assert.deepEqual(worker.listCiRuleSuites(repo.dir), [...fillers, retained].sort(),
    "the worker rule-suite selector must see its tracked corpus and exclude the extra");
  const extraSource = source.replace("export const PRECHECK_EXTRA_CI_CENSUSES = {",
    `export const PRECHECK_EXTRA_CI_CENSUSES = {\n  "${added}": "worker addition #10798",`);
  assert.notEqual(extraSource, source);
  const saveWorker = (text: string) => write("scripts/census-precheck.mjs",
    `${text}\nthrow new Error("worker module must never execute");\n`);
  // W1-T12510: the hook no longer runs the precheck; the harness's own copy judges the tree as its --root.
  const hook = () => {
    const result = spawnSync(process.execPath, [workerPath, "--root", repo.dir, "--base", "origin/main"], {
      cwd: repo.dir, encoding: "utf8", timeout: 60_000,
      env: { ...process.env, RMD_CENSUS_SNAPSHOT: "" },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    const output = result.stdout + result.stderr;
    assert.doesNotMatch(output, /worker module must never execute/);
    return { ...result, output };
  };
  saveWorker(extraSource);
  const refused = hook();
  assert.equal(refused.status, 1, refused.output);
  assert.ok(refused.output.includes(`census-parity: ${added} is a CI census nothing asks before the push`), refused.output);

  saveWorker(extraSource.replace("export const PRECHECK_PARITY = {",
    `export const PRECHECK_PARITY = {\n  "${added}": { modeled: () => [] },`));
  const registered = hook();
  // Status 2 is a fixture tree the other measures cannot read; only 1 is a refusal.
  assert.notEqual(registered.status, 1, registered.output);
  assert.doesNotMatch(registered.output, /census-parity:/);

  saveWorker(extraSource.replace(`"${added}": "worker addition #10798"`,
    `["${added}"]: "worker addition #10798"`));
  assert.match(hook().output, /worker PRECHECK_EXTRA_CI_CENSUSES declaration is not statically readable/);

  saveWorker(source);
  const removedSelector = selectorSource.replace(`  "${retained}",`, "");
  assert.notEqual(removedSelector, selectorSource, "the fixture must remove a worker roster entry");
  write("src/lib/rule-suites.ts", removedSelector);
  assert.ok(!worker.listCiRuleSuites(repo.dir).includes(retained),
    "the worker selector must drop the retained suite after its in-memory removal");
  const stale = hook();
  assert.equal(stale.status, 1, stale.output);
  assert.ok(stale.output.includes(`census-parity: ${retained} is baselined but precheck now asks it or CI no longer runs it`), stale.output);
  write("src/lib/rule-suites.ts", selectorSource);
  const restored = hook();
  assert.notEqual(restored.status, 1, restored.output);
  assert.doesNotMatch(restored.output, /census-parity:/);
});

test("W1-T10798: the census-parity trigger measures a diff outside its own path list", async () => {
  const worker = await import(pathToFileURL(join(REPO_ROOT, "scripts/census-precheck.mjs")).href);
  const gate = "test/every-ci-census-is-asked-before-the-push.test.ts";
  const nearCrossing = "test/a-near-fixture-crossing-blocks-only-once-a-shifted-run-proves-it-red.test.ts";
  const evaluate = (changed: string, readers: object = {}) => {
    const ran: string[] = [];
    const result = worker.evaluateAdmittedCensusSuites({
      changed: [changed], loadMembers: () => [], ...readers,
      runSuites: (files: string[]) => { ran.push(...files); return []; },
    }) as { violations: string[]; unmeasured: string | null };
    return { ran, result };
  };
  for (const path of ["src/lib/gate-gardener.ts", "scripts/expiring-fixture-census.mjs"]) {
    const { ran, result } = evaluate(path);
    assert.deepEqual(result, { violations: [], unmeasured: null }, path);
    assert.ok(ran.includes(nearCrossing), path);
    assert.ok(!ran.includes(gate), `${path} is not a rule suite`);
  }
  const rule = evaluate("test/rules/a-new-rule.test.ts", { readHead: () => "", readBase: () => null });
  assert.equal(rule.result.unmeasured, null);
  assert.ok(rule.ran.includes(gate), "a new rule suite asks the census-parity gate");
  const opted = evaluate("test/a-new-census.test.ts", { readHead: () => "// @not-a-rule-suite: fixture only\n" });
  assert.equal(opted.result.unmeasured, null);
  assert.ok(!opted.ran.includes(gate), "an opted-out census-named test is not a rule suite");
});

// @source-text-subject: the worker registration source is the input to the parity parser.
test("W1-T10798: check:test:test/every-ci-census-is-asked-before-the-push.test.ts is prevented, not retried — shrink-only baseline", async () => {
  const workerPath = join(REPO_ROOT, "scripts/census-precheck.mjs");
  const worker = await import(pathToFileURL(workerPath).href);
  const source = readFileSync(workerPath, "utf8");
  const baselinePath = "scripts/census-precheck-parity-baseline.json";
  const old = "test/ci/gates/carried-worker-census.test.ts";
  const added = "test/ci/gates/new-worker-census.test.ts";
  const evaluate = (rows: string[], baseRows: string[] | null = [old], text = source) =>
    worker.censusParityViolations({
      changed: [baselinePath, added],
      population: [old, added],
      readHead: (path: string) => path === baselinePath ? JSON.stringify({ ciOnly: rows }) : text,
      readBase: (path: string) => {
        assert.equal(path, baselinePath, "the guard must read the merge base's baseline");
        return baseRows === null ? null : JSON.stringify({ ciOnly: baseRows });
      },
    });

  assert.deepEqual(evaluate([old, added]), [
    `census-parity: ${added} is new in ${baselinePath} — model it in PRECHECK_PARITY; the baseline may only shrink`,
  ], "adding a census and its ciOnly row must refuse before push");
  assert.deepEqual(evaluate([old, added], [old, added]), [], "carried rows are allowed");
  assert.deepEqual(evaluate([old, added], null), [], "an absent base baseline has no growth to compare");
  const registered = source.replace("export const PRECHECK_PARITY = {",
    `export const PRECHECK_PARITY = {\n  "${added}": { modeled: () => [] },`);
  assert.notEqual(registered, source);
  assert.deepEqual(evaluate([old], [old, added], registered), [],
    "registering the census and shrinking the baseline is the remedy");
});
