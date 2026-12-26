/**
 * The hosted pre-open gate also runs the tests a build is most likely to break, and says whose failure each red one is.
 *
 * The logic is driven with small texts and a clock of its own; the script is driven on real repositories with real test files.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import {
  diffWords, emptyReport, failureText, HOSTED_LIMITS, planSuites, predictedWallMs, RANKED_BUDGET_MS, RANKED_LONGEST_MS, RANKED_SUITES,
  rankByWords, readSuiteRun, repeatedReds, runPlan, type PlannedSuite, type SuiteChild, type SuitePlan, type SuiteReport,
} from "#src/lib/nearby-suites.js";
// @ts-expect-error Repository script ports have no emitted declarations.
import { main, planCheckout, reportLines, runCheckout } from "#scripts/nearby-suites.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

test("nearby suites: a test that only reads the changed file as text ranks first, and words every test has count for nothing", () => {
  const diff = [
    "diff --git a/src/lib/gate.ts b/src/lib/gate.ts", "--- a/src/lib/gate_headerOnly.ts", "+++ b/src/lib/gate_headerOnly.ts",
    "@@ -10,2 +10,2 @@ export function enclosingFunction(", "-  const removedMarker = 1;", "+  assertEverywhere(addedMarker);", "--- droppedDecrement",
  ].join("\n");
  const words = diffWords(diff);
  assert.deepEqual([...words].sort(), ["addedMarker", "assertEverywhere", "droppedDecrement", "enclosingFunction", "export", "function", "removedMarker"],
    "both sides and the hunk's function, without the file names in the headers");

  const texts = new Map(Array.from({ length: 40 }, (_, i) => [`test/other-${String(i).padStart(2, "0")}.test.ts`, "assertEverywhere(1)"]));
  texts.set("test/reads-text.test.ts", 'assert.match(readFileSync("a.ts", "utf8"), /removedMarker.*enclosingFunction/); assertEverywhere');
  texts.set("test/z-one-word.test.ts", "addedMarker assertEverywhere");
  texts.set("test/a-one-word.test.ts", "addedMarker addedMarker addedMarker");
  assert.deepEqual(rankByWords(words, texts), ["test/reads-text.test.ts", "test/a-one-word.test.ts", "test/z-one-word.test.ts"],
    "a word counts once per file, equal scores go by name, and a file with common words only is not ranked");
  assert.deepEqual(rankByWords(new Set(), texts), []);
});

const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `test/${prefix}-${String(i).padStart(3, "0")}.test.ts`);
const planned = (over: Partial<Parameters<typeof planSuites>[0]>, parts = 3) => Array.from({ length: parts }, (_, i) => planSuites({
  head_sha: HEAD, base_sha: BASE, part: `${i + 1}/${parts}`, own: [], ranked: [], recent: [], rule: [], atBase: new Set(), manifest: { files: {} }, ...over,
}));

test("nearby suites: the parts share one plan with no suite twice, own tests first, and as many ranked suites as their own time allows", () => {
  const [own, ranked, rule] = [names("own", 2), names("ranked", RANKED_SUITES + 5), names("rule", 30)];
  const files: Record<string, number> = Object.fromEntries([...own, ...ranked, ...rule].map((suite) => [suite, 10_000]));
  files[ranked[1]!] = RANKED_LONGEST_MS + 1;
  files[rule[0]!] = 90_000;
  const plans = planned({ own, ranked: [own[0]!, ...ranked, rule[1]!], rule: [...rule, ranked[0]!, own[1]!], atBase: new Set([own[0]!, ...rule]), manifest: { files } });
  const all = plans.flatMap((plan) => plan.suites);
  assert.equal(new Set(all.map(({ suite }) => suite)).size, all.length, "no suite is in two parts");
  const of = (source: string) => all.filter((planned) => planned.source === source).map(({ suite }) => suite).sort();
  assert.deepEqual([of("own"), of("rule")], [own, rule]);
  assert.deepEqual(of("ranked"), ranked.slice(0, RANKED_SUITES).filter((suite) => suite !== ranked[1]), "the first places, without the one that is too long");
  assert.deepEqual(plans[0]!.left_out, [ranked[1]], "which is named");
  for (const { suites, predicted_ms } of plans) {
    const order = (planned: PlannedSuite) => ["own", "ranked", "recent", "rule"].indexOf(planned.source);
    assert.deepEqual(suites, [...suites].sort((x, y) => order(x) - order(y) || y.ms - x.ms), "the likeliest failures first, and of each kind the longest first");
    assert.equal(predicted_ms, predictedWallMs(suites.map(({ ms }) => ms)));
  }
  assert.deepEqual(all.filter(({ at_base }) => at_base).map(({ suite }) => suite).sort(), [own[0], ...rule].sort());

  const long = names("ranked", 5);
  const many = names("rule", 400);
  const tight = planned({ ranked: long, rule: many, manifest: { files: Object.fromEntries([...long.map((suite) => [suite, RANKED_BUDGET_MS / 3]), ...many.map((suite) => [suite, 60_000])]) } });
  assert.equal(tight.flatMap((plan) => plan.suites).filter(({ source }) => source === "ranked").length, 3, "a long list of rule suites takes no ranked suite's place");
  assert.deepEqual(tight[2]!.left_out, long.slice(3));
  assert.deepEqual([predictedWallMs([]), predictedWallMs([9, 5, 4, 3])], [0, 9]);
  for (const part of ["0/3", "4/3", "3", "1/0"]) assert.throws(() => planSuites({ head_sha: HEAD, base_sha: BASE, part, own: [], ranked: [], recent: [], rule: [], atBase: new Set(), manifest: { files: {} } }), /is not a part/);
});

test("nearby suites: a test that lately failed on several branches runs without a word in common with the diff", () => {
  const listed = repeatedReds({ suites: { "test/once.test.ts": 1, "test/walks-b.test.ts": 2, "test/often.test.ts": 7, "test/walks-a.test.ts": 2, "test/endless.test.ts": 3 } });
  assert.deepEqual(listed, ["test/often.test.ts", "test/endless.test.ts", "test/walks-a.test.ts", "test/walks-b.test.ts"]);
  const files = { ...Object.fromEntries(listed.map((suite) => [suite, 40_000])), "test/endless.test.ts": RANKED_LONGEST_MS + 1, "test/near.test.ts": RANKED_LONGEST_MS, "test/nearer.test.ts": RANKED_LONGEST_MS };
  const [plan] = planned({ ranked: ["test/near.test.ts", "test/nearer.test.ts", "test/often.test.ts"], recent: listed, rule: ["test/walks-b.test.ts"], manifest: { files } }, 1);
  assert.deepEqual(plan!.suites.map(({ suite, source }) => [suite, source]), [
    ["test/near.test.ts", "ranked"], ["test/nearer.test.ts", "ranked"], ["test/often.test.ts", "ranked"],
    ["test/walks-a.test.ts", "recent"], ["test/walks-b.test.ts", "recent"],
  ], "each suite once, and the ranked ones' time is not theirs");
  assert.deepEqual(plan!.left_out, ["test/endless.test.ts"]);
});

const summary = (fail: number) => `ℹ tests 3\nℹ fail ${fail}\n`;
const PASS: SuiteChild = { status: 0, output: summary(0) };
const red = (title: string): SuiteChild => ({ status: 1, output: `✖ an earlier line (1ms)\n${summary(1)}\n✖ failing tests:\n\ntest at test/x.test.ts:1:1\n✖ ${title} (1.5ms)\n  AssertionError\n` });

test("nearby suites: only a run whose summary agrees with its exit status is a pass or a failure", () => {
  assert.deepEqual(readSuiteRun(PASS), { result: "pass" });
  assert.deepEqual(readSuiteRun(red("it holds")), { result: "fail", titles: ["it holds"] });
  const long = `${red("it holds").output}${"  a line of the whole file\n".repeat(50)}`;
  const text = failureText(long);
  assert.match(text, /^✖ failing tests:\n\ntest at .*\n✖ it holds \(1\.5ms\)\n  AssertionError\n/, "the message is kept, and what the suite printed before is not");
  assert.equal(text.split("\n").length, 15, "a file that the message quotes is cut");
  const unfinished: Array<[SuiteChild, RegExp]> = [
    [{ status: 0, output: "nothing ran" }, /ended with 0 and no test summary/],
    [{ status: 1, output: "sudo: a password is required" }, /ended with 1 and no test summary/],
    [{ status: 0, output: summary(2) }, /ended with 0/], [{ status: 1, output: summary(0) }, /ended with 1/],
    [{ status: 124, output: summary(1) }, /ran out of time/], [{ status: 137, output: "" }, /ran out of time/],
    [{ status: null, signal: "SIGKILL", output: "" }, /ended with SIGKILL/],
    [{ status: null, output: "", error: new Error("spawn ENOENT") }, /did not start: spawn ENOENT/],
  ];
  for (const [child, reason] of unfinished) {
    const run = readSuiteRun(child);
    assert.ok(run.result === "unfinished");
    assert.match(run.reason, reason);
  }
});

type Answers = Record<string, SuiteChild | { head?: SuiteChild[]; base?: SuiteChild }>;

/** One part over suites whose runs are given in advance; every run takes `each` ms of the part's own clock. */
async function part(answers: Answers, { each = 1_000, absent = [] as string[] } = {}) {
  let at = 0;
  const asked: string[] = [];
  const saved: SuiteReport[] = [];
  const suites: PlannedSuite[] = Object.keys(answers).map((suite) => ({ suite, source: "ranked", ms: 1, at_base: !absent.includes(suite) }));
  const plan: SuitePlan = { head_sha: HEAD, base_sha: BASE, part: "1/1", predicted_ms: 5, suites, left_out: ["test/long.test.ts"] };
  const report = await runPlan("1-a", plan, {
    now: () => at,
    pool: async (list, run) => { for (const suite of list) await run(suite); },
    runSuite: async (suite, where, limitMs) => {
      assert.equal(limitMs, HOSTED_LIMITS.endMs - at, "a run may take what is left of the part");
      at += each;
      asked.push(`${where} ${suite}`);
      const answer = answers[suite]!;
      if ("status" in answer) return answer;
      return where === "base" ? answer.base! : answer.head!.shift()!;
    },
    tail: (output) => output.trim().split("\n").at(-1)!.trim(),
    save: (state) => saved.push(structuredClone(state)),
  });
  return { report, saved, asked };
}

test("nearby suites: a failure is the build's only when it fails twice at the head and not at the merge base", async () => {
  const { report, asked } = await part({
    green: PASS,
    broken: { head: [red("first run"), red("it holds")], base: PASS },
    added: { head: [red("new"), red("new")] },
    old: { head: [red("known"), red("known")], base: red("known") },
    busy: { head: [red("late"), PASS] },
  }, { absent: ["added"] });
  assert.equal(report.result, "fail");
  assert.deepEqual(report.failing, [
    { suite: "broken", source: "ranked", base: "passed", titles: ["it holds"], detail: "AssertionError" },
    { suite: "added", source: "ranked", base: "absent", titles: ["new"], detail: "AssertionError" },
  ]);
  assert.deepEqual([report.main_failing, report.passed_alone, report.unjudged], [[{ suite: "old", titles: ["known"] }], ["busy"], []]);
  assert.ok(!asked.includes("base added") && !asked.includes("base busy"), "nothing is asked of the merge base without need");
  assert.ok(!("reason" in report));
  const mine = await part({ green: PASS, old: { head: [red("known"), red("known")], base: red("known") }, busy: { head: [red("late"), PASS] } });
  assert.deepEqual([mine.report.result, mine.report.failing], ["pass", []], "a failure that main has, and one a busy machine made, leave a pass");
});

test("nearby suites: what could not finish is never a pass and never the build's failure", async () => {
  const cut: SuiteChild = { status: 124, output: "" };
  const { report } = await part({
    once: cut,
    again: { head: [red("x"), cut] },
    base: { head: [red("x"), red("x")], base: cut },
  });
  assert.deepEqual([report.result, report.failing, report.reason], ["incomplete", [], "0 suites were not reached and 3 could not be judged"]);
  assert.deepEqual(report.unjudged, [
    { suite: "once", reason: "ran out of time" },
    { suite: "again", reason: "failed, and its second run ran out of time" },
    { suite: "base", reason: "failed twice, and at the merge base ran out of time" },
  ]);

  const late = await part({ first: { head: [red("x"), red("x")], base: PASS }, second: PASS, third: PASS }, { each: HOSTED_LIMITS.endMs / 2 });
  assert.deepEqual([late.report.result, late.report.not_reached, late.report.run], ["incomplete", ["second", "third"], ["first"]]);
  assert.deepEqual(late.report.unjudged.map(({ reason }) => reason), ["failed twice, and at the merge base was not run: the part ran out of time"]);
  const { reason: _reason, ...first } = late.saved[0]!;
  assert.deepEqual([first.result, late.saved[0]!.reason], ["incomplete", "the run did not end"], "a part that is cut off leaves a report that says so");
  assert.deepEqual(late.saved[1]!.run, ["first"], "and names what it had run by then");
  assert.ok(late.saved.slice(0, -1).every(({ result }) => result === "incomplete"));
});

/** A repository with the few files the script needs, and node's own runner for its tests. */
function fixture() {
  const repo = gitRepo({ kind: "nearby" });
  const put = (files: Record<string, string>, message: string) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), text);
    }
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", message);
  };
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"));
  const check = (body: string) => `import assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\nimport { test } from "node:test";\n${body}\n`;
  put({
    ".gitignore": "node_modules\n", "package.json": '{"type":"module"}\n', "scripts/test-tier-manifest.json": '{"thresholdMs":5000,"files":{}}\n',
    "test/setup/tmp-hygiene.ts": "export {};\n",
    ...Object.fromEntries(names("rules/r", 20).map((path) => [path, check('test("a rule", () => {});')])),
    "scripts/gate.mjs": "export const answer = ['keptMarker', 'mainsMarker'];\n",
    "test/reads-text.test.ts": check(`test("the marker stays", () => assert.match(readFileSync("scripts/gate.mjs", "utf8"), /keptMarker/, "password=hunter2hunter2"));`),
    "test/broken-on-main.test.ts": check('test("mainsMarker was never here", () => assert.fail("old"));'),
  }, "chore: main");
  repo.git("branch", "trunk");
  put({
    "scripts/gate.mjs": "export const answer = ['renamedMarker'];\n",
    "test/new.test.ts": check('test("renamedMarker is new", () => {});'),
  }, "feat: the build");
  return repo;
}

const WITHOUT_RULES = (plan: SuitePlan): SuitePlan => ({ ...plan, suites: plan.suites.filter(({ source }) => source !== "rule") });

test("nearby suites: on a real checkout the older test a build broke is its failure, and main's own is not", async () => {
  const repo = fixture();
  const plan = planCheckout(repo.dir, "trunk", "1/1") as SuitePlan;
  assert.deepEqual([plan.head_sha, plan.base_sha], [repo.git("rev-parse", "HEAD"), repo.git("rev-parse", "trunk")]);
  assert.equal(plan.suites.filter(({ source }) => source === "rule").length, 20);
  assert.deepEqual(plan.suites.filter(({ source }) => source !== "rule").map(({ suite, source, at_base }) => [suite, source, at_base]).sort(), [
    ["test/broken-on-main.test.ts", "ranked", true], ["test/new.test.ts", "own", false], ["test/reads-text.test.ts", "ranked", true],
  ]);

  const written: string[] = [];
  const report = await runCheckout(repo.dir, WITHOUT_RULES(plan), { gateId: "1-a", concurrency: 2, write: (text: string) => written.push(text) }) as SuiteReport;
  assert.deepEqual([report.result, report.failing.map(({ suite, base, titles }) => [suite, base, titles])], ["fail", [["test/reads-text.test.ts", "passed", ["the marker stays"]]]]);
  assert.match(report.failing[0]!.detail, /password=<redacted>/);
  assert.doesNotMatch(JSON.stringify(report), /hunter2/);
  assert.deepEqual(report.main_failing.map(({ suite }) => suite), ["test/broken-on-main.test.ts"]);
  assert.equal(repo.git("worktree", "list").split("\n").length, 1, "the merge base's tree is taken down again");
  assert.match(written.join(""), /ℹ fail 1/, "the whole output is in the log");
  assert.deepEqual(reportLines({ ...report, passed_alone: ["test/p.test.ts"], unjudged: [{ suite: "test/u.test.ts", reason: "ran out of time" }], reason: "why" }).slice(2), [
    "nearby-suites: the build's (ranked, base passed): test/reads-text.test.ts: the marker stays", "nearby-suites: main's too: test/broken-on-main.test.ts",
    "nearby-suites: passed alone: test/p.test.ts", "nearby-suites: not judged: test/u.test.ts: ran out of time",
  ]);
});

test("nearby suites: every process of the head is started through the given command, and a merge base that cannot be made judges nothing", async (t) => {
  const repo = fixture();
  const plan = WITHOUT_RULES(planCheckout(repo.dir, "trunk", "1/1") as SuitePlan);
  const dir = ownedFixtureDir(t, "nearby").dir;
  const seen = join(dir, "seen");
  writeFileSync(join(dir, "as.sh"), `#!/bin/sh\necho "$@" >> ${seen}\nexec "$@"\n`, { mode: 0o755 });
  const only = (suite: string) => ({ ...plan, suites: plan.suites.filter((planned) => planned.suite === suite) });
  const baseDir = join(dir, "base");
  const report = await runCheckout(repo.dir, only("test/reads-text.test.ts"), { gateId: "1-a", as: [join(dir, "as.sh")], baseDir, write: () => {} }) as SuiteReport;
  assert.equal(report.failing.length, 1);
  const started = readFileSync(seen, "utf8").trim().split("\n");
  assert.deepEqual(started.map((line) => ["--test", "worktree add", "ln -s"].find((what) => line.includes(what))), ["--test", "--test", "worktree add", "ln -s", "--test"]);
  assert.ok(existsSync(baseDir), "a tree the caller placed is the caller's to remove");

  const again = await runCheckout(repo.dir, only("test/reads-text.test.ts"), { gateId: "1-a", baseDir, write: () => {} }) as SuiteReport;
  assert.deepEqual([again.result, again.failing], ["incomplete", []]);
  assert.match(again.unjudged[0]!.reason, /at the merge base did not start: the merge base could not be checked out/);
});

test("nearby suites: the command plans first, then runs that plan, and says in its report when it measured nothing", async (t) => {
  const repo = fixture();
  const dir = ownedFixtureDir(t, "nearby").dir;
  const [plan, out] = [join(dir, "plan.json"), join(dir, "suites.json")];
  const log: string[] = [];
  const run = (...args: string[]) => main(args, { env: { GATE_ID: "1-a", HEAD_SHA: HEAD }, log: (line: string) => log.push(line) });
  const report = () => JSON.parse(readFileSync(out, "utf8")) as SuiteReport;
  assert.equal(await run("--repo", repo.dir, "--main", "trunk", "--plan-only", "--plan", plan, "--out", out), 0);
  assert.ok(!existsSync(out), "a plan is not a report");
  const whole = JSON.parse(readFileSync(plan, "utf8")) as SuitePlan;
  assert.match(log.pop()!, /planned 23 suites for part 1\/1/);
  assert.equal(await run("--repo", repo.dir, "--main", "trunk", "--plan-only"), 0);

  const exits: Array<[string, number, string]> = [["test/new.test.ts", 0, "pass"], ["test/reads-text.test.ts", 1, "fail"]];
  for (const [suite, code, result] of exits) {
    writeFileSync(plan, JSON.stringify({ ...whole, suites: whole.suites.filter((planned) => planned.suite === suite) }));
    assert.equal(await run("--repo", repo.dir, "--plan", plan, "--out", out, "--no-limit", "--", "env"), code);
    assert.deepEqual([report().result, report().gate_id, report().head_sha], [result, "1-a", whole.head_sha]);
  }
  for (const [args, reason] of [[["--repo", repo.dir, "--main", "no-such-ref"], /git merge-base failed/], [[], /--repo <checkout> is required/]] as Array<[string[], RegExp]>) {
    assert.equal(await run(...args, "--out", out), 2);
    assert.deepEqual([report().result, report().head_sha, report().run], ["incomplete", HEAD, []]);
    assert.match(report().reason!, reason);
  }
  assert.equal(emptyReport("1-a", { ...whole, part: "2/3" }, "why").part, "2/3");
});
