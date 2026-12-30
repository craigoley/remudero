/**
 * W1-T12044: a gardener reads scripts/prose-load.mjs, ranks files by how hard they are to read times how often they are
 * read, and files a task to rewrite the first one that has no open rewrite task. Everything here is the production path
 * but GitHub and the landing: the real script measures the fixture, its git history says what landed, and the real
 * machine-filing guard admits the task.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { fixedClock } from "#src/lib/clock.js";
import { flowGardenPass } from "#src/lib/garden-registry.js";
import { gardenPassDue, gardenStatePath, type GardenerDeps, type GardenLandOpts } from "#src/lib/gardener.js";
import { plainLanguageGardenSpec, readMeasuredRewrites, runPlainLanguageGarden } from "#src/lib/plain-language-gardener.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const START = Date.parse("2026-12-01T06:00:00Z");
const DAY = 24 * 60 * 60_000;
const GLOSSARY = "| Term | Meaning | Do not use | Source |\n|---|---|---|---|\n| operator | The person who decides. | human | a |\n";
/** Text with `capitals` words in capitals and `glossary` words the glossary says not to use. */
const hard = (capitals: number, glossary = 0): string => `${"NEVER ".repeat(capitals)}${"human ".repeat(glossary)}reads.`;
const comment = (capitals: number): string => `// ${hard(capitals)}\nexport const x = 1;\n`;

function world(t: TestContext, files: Record<string, string>, rows: Record<string, unknown>[] = []) {
  const repo = gitRepo({ scope: t, kind: "plain-language" });
  const { dir: root } = ownedFixtureDir(t, "plain-language-state");
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  if (rows.length > 0) writeLedger(rows, { dir: stateDir });
  const box = { now: START, minted: 0 };
  const landed: Array<GardenLandOpts & { text: string; task: Task }> = [];
  const logs: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const commit = (changes: Record<string, string>, message: string): void => {
    for (const [path, text] of Object.entries(changes)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), text);
    }
    repo.git("add", "-A");
    repo.git("commit", "--quiet", "--allow-empty", "-m", message);
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  };
  commit({
    "docs/glossary.md": GLOSSARY, "docs/plain-language.md": "# The writing standard\n", "plan/tasks.yaml": "[]\n",
    "scripts/prose-load.mjs": `import { main } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "scripts/prose-load.mjs")).href)};\nprocess.exitCode = main(process.argv.slice(2));\n`, ...files,
  }, "seed");
  const deps = (): GardenerDeps => ({
    stateDir, repoRoot: repo.dir, clock: fixedClock(box.now), seed: 1, mergedPlanLint: () => undefined, prState: () => "merged",
    log: (step, fields = {}) => void logs.push({ step, fields }),
    openWorkspace: () => {
      const { dir } = ownedFixtureDir(t, "plain-language-workspace");
      return {
        root: dir, branch: "task-files-landing",
        land: (opts) => {
          const text = readFileSync(join(dir, opts.paths[0]!), "utf8");
          landed.push({ ...opts, text, task: loadPlanFromYaml(text, opts.paths[0]!).tasks[0]! });
          return `https://github.com/acme/remudero/pull/${landed.length}`;
        },
        dispose: () => {},
      };
    },
  });
  const mint = () => `W1-T${999_000 + ++box.minted}`;
  return {
    box, landed, logs, commit, deps, mint, stateDir,
    /** One pass a day: what it filed, or undefined. */
    async pass() {
      const before = landed.length;
      await runPlainLanguageGarden(plainLanguageGardenSpec(deps(), { mintTaskId: mint }), deps());
      box.now += DAY;
      return landed[before];
    },
    /** The filing's pull request merges: the plan holds the task. */
    plan: (filing: { paths: string[]; text: string }) => commit({ [filing.paths[0]!]: filing.text }, "chore(plan): file a rewrite"),
    /** The rewrite itself merges. */
    rewrite: (task: Task, changes: Record<string, string>) => commit(changes, `docs: rewrite\n\nRemudero-Task: ${task.id}`),
    remove(file: string, task: Task): void {
      rmSync(join(repo.dir, file));
      commit({}, `docs: remove\n\nRemudero-Task: ${task.id}`);
    },
    scorecard: () => logs.findLast(({ step }) => step === "plain-language.scorecard")!.fields,
    record: () => (JSON.parse(readFileSync(gardenStatePath(stateDir, "plain-language"), "utf8")) as { classes: { rewrite: { alpha: number; beta: number } } }).classes.rewrite,
  };
}

const plannedTask = (id: string, file: string, repo = "remudero"): string =>
  `- id: ${id}\n  title: t\n  repo: ${repo}\n  depends_on: []\n  type: implement\n  verify: auto\n  risk: low\n  status: merged\n  attempts: 0\n  files:\n    - ${file}\n  acceptance:\n    - claim: c\n      proof: "unit test: c"\n`;
const session = (task_id: string, n: number, extra: Record<string, unknown> = {}) =>
  ({ ts: new Date(START - DAY).toISOString(), step: "worker.assignment", run_id: `${task_id}-${n}`, task_id, ...extra });

test("W1-T12044 criterion 1: each pass files one rewrite of the first file, by difficulty times reads, that has no open rewrite task", async (t) => {
  const w = world(t, {
    "docs/hardest.md": hard(30), "docs/easier.md": hard(12), "src/read-often.ts": comment(5), "src/read-elsewhere.ts": comment(6),
    "docs/generated.md": `<!-- AUTO-GENERATED -- DO NOT EDIT BY HAND. -->\n${hard(400)}`,
    "plan/tasks.yaml": plannedTask("W1-T1", "src/read-often.ts") + plannedTask("W1-T2", "src/read-elsewhere.ts", "site"),
  }, [
    ...Array.from({ length: 10 }, (_, n) => session("W1-T1", n)),
    // Another repository's sessions, a judge's and one outside the window do not read this file.
    ...Array.from({ length: 50 }, (_, n) => session("W1-T2", n)),
    ...Array.from({ length: 50 }, (_, n) => session("W1-T1", 100 + n, { lane: "judge" })),
    { ...session("W1-T1", 200), ts: "2026-09-01T00:00:00.000Z" },
  ]);
  const filed: string[] = [];
  for (let day = 0; day < 5; day += 1) {
    const filing = await w.pass();
    if (filing === undefined) continue;
    filed.push(filing.task.files![0]!);
    w.plan(filing);
  }
  assert.deepEqual(filed, ["src/read-often.ts", "docs/hardest.md", "docs/easier.md", "src/read-elsewhere.ts"],
    "5 capitals read 10 times come before 30 read once; each file is filed once, and the generated file and the glossary never");
  assert.equal(w.scorecard().open_rewrites, 4);
  const first = w.logs.find(({ step }) => step === "plain-language.scorecard")!.fields as { ranked: Array<{ file: string; score: number; reads: number }>; reads_from: string };
  assert.deepEqual(first.ranked[0], { kind: "code-comments", file: "src/read-often.ts", score: 5, reads: 10 });
  assert.equal(first.reads_from, "ledger");
});

test("W1-T12044 criterion 1: CLAUDE.md is read by every build and fix session, and a file no session names is weighed by its size", async (t) => {
  const w = world(t, {
    "CLAUDE.md": hard(4), "AGENTS.md": `<!-- AUTO-GENERATED -- DO NOT EDIT BY HAND. -->\n${hard(300)}`, "doctrine/large.md": `${hard(3)}\n\n${"plain words are read here. ".repeat(200)}`, "doctrine/small.md": hard(5), "docs/one.md": hard(7),
  }, Array.from({ length: 5 }, (_, n) => session("W1-T404", n)));
  await w.pass();
  const ranked = w.scorecard().ranked as Array<{ file: string; reads: number }>;
  assert.deepEqual(ranked.map(({ file }) => file), ["CLAUDE.md", "doctrine/large.md", "docs/one.md", "doctrine/small.md"]);
  assert.equal(ranked[0]!.reads, 5);
  assert.ok(ranked[1]!.reads > 1 && ranked[3]!.reads < 1, "a file of average size counts as one read");
  assert.deepEqual(w.landed[0]!.task.files, ["CLAUDE.md", "AGENTS.md"], "the index generated from CLAUDE.md is rewritten with it");

  // An archive that cannot be read makes the count unknown, so size stands in for all of them.
  writeFileSync(join(w.stateDir, "ledger.2026-11-20T00-00-00-000Z.ndjson.gz"), "not gzip");
  await w.pass();
  assert.equal(w.scorecard().reads_from, "size");
});

test("W1-T12044 criterion 1: a rewrite in the ops catalog or the landing queue is open, a superseded one until its successor lands, and an unreadable catalog files nothing", async (t) => {
  const w = world(t, { "docs/a.md": hard(9), "docs/b.md": hard(4), "docs/c.md": hard(3),
    "plan/tasks.yaml": plannedTask("W1-T77", "docs/a.md") });
  const refused = plainLanguageGardenSpec(w.deps(), { mintTaskId: w.mint, opsSnapshot: () => ({ outcome: "unavailable" }) as never });
  await assert.rejects(runPlainLanguageGarden(refused, w.deps()), /ops catalog is unreadable/);
  assert.equal(w.landed.length, 0);

  w.box.now += DAY;
  const filing = (await w.pass())!;
  assert.equal(filing.task.files![0], "docs/a.md");
  const ops = loadPlanFromYaml(filing.text, "ops.yaml");
  const again = plainLanguageGardenSpec(w.deps(), { mintTaskId: w.mint, opsSnapshot: () => ({ outcome: "ok", plan: ops }) as never });
  await runPlainLanguageGarden(again, w.deps());
  assert.equal(w.landed.at(-1)!.task.files![0], "docs/b.md", "a task in the ops catalog holds its file");

  // The first filing is retired for a successor, the second still waits to land, and both texts have changed since.
  w.plan({ ...filing, text: filing.text.replace("  status: queued\n", "  status: blocked\n  retirement: retired\n  superseded_by: W1-T77\n") });
  const waiting = join(w.stateDir, "task-files-landing-pending", w.landed.at(-1)!.paths[0]!);
  mkdirSync(dirname(waiting), { recursive: true });
  writeFileSync(waiting, w.landed.at(-1)!.text);
  writeFileSync(`${waiting}.meta.json`, "{}");
  w.commit({ "docs/a.md": hard(10), "docs/b.md": hard(5) }, "docs: grow");
  w.box.now += DAY;
  assert.equal((await w.pass())!.task.files![0], "docs/c.md");
  w.commit({}, "docs: the successor\n\nRemudero-Task: W1-T77");
  assert.equal((await w.pass())!.task.files![0], "docs/a.md");
});

test("W1-T12044 criterion 2: a filed task names the file, its measurements and its most broken rules, and requires that the meaning is kept", async (t) => {
  const long = `${"word ".repeat(30)}ends.`;
  const w = world(t, { "docs/hard.md": `${hard(3, 6)}\n\n${long}\n` });
  const { task, text, body, paths } = (await w.pass())!;
  assert.match(task.title, /docs\/hard\.md/);
  assert.deepEqual(task.files, ["docs/hard.md"]);
  assert.equal(task.origin, "plain-language:documents:docs/hard.md#long1-capitals3-glossary6");
  assert.match(task.rationale!, /1 sentences over 25 words, 3 words in capitals and 6 words docs\/glossary\.md says not to use/);
  const design = task.design!;
  const rules = ["rule 2, one word with one meaning (6 ", "rule 9, normal capitals (3 ", "rule 1, one sentence with one idea (1 "].map((rule) => design.indexOf(rule));
  assert.ok(rules.every((at) => at >= 0), design);
  assert.deepEqual(rules, [...rules].sort((a, b) => a - b), "the rule broken most comes first");
  assert.match(design, /Keep every rule, every number and every machine-read token exactly as it is/);
  const kept = task.acceptance!.find(({ claim }) => claim.startsWith("invariant:meaning-kept"));
  assert.match(kept!.claim, /every rule, number and machine-read part of docs\/hard\.md is still there/);
  assert.match(task.acceptance![0]!.claim, /fewer than 10 /);
  // The machine-filing path as it stands: machine-authored, for a person or judge, and not dispatched before a release.
  assert.deepEqual([task.author_class, task.verify, task.dispatch_hold], ["machine", "human", true]);
  const proof = /proof: grep: (.+) in (\S+)$/.exec(body)!;
  assert.equal(proof[2], paths[0]);
  assert.match(text, new RegExp(proof[1]!));
});

test("W1-T12044 criterion 3: a landed rewrite is recorded before and after, and one that did not improve is not filed again at those measurements", async (t) => {
  const w = world(t, { "docs/stuck.md": hard(20), "docs/better.md": hard(10) });
  const stuck = (await w.pass())!;
  w.plan(stuck);
  // The rewrite swaps words in capitals for as many glossary words, so nothing is easier to read.
  w.rewrite(stuck.task, { "docs/stuck.md": hard(5, 15) });
  const better = (await w.pass())!;
  assert.equal(better.task.files![0], "docs/better.md", "docs/stuck.md still ranks first, and is held");
  assert.deepEqual(readMeasuredRewrites(w.stateDir), [{
    task_id: stuck.task.id, kind: "documents", file: "docs/stuck.md", before: { longSentences: 0, capitalWords: 20, avoidedWords: 0 },
    after: { longSentences: 0, capitalWords: 5, avoidedWords: 15 }, improved: false, measured_at: new Date(START + DAY).toISOString(),
  }]);
  assert.deepEqual(w.scorecard().rewrites_measured, readMeasuredRewrites(w.stateDir));
  assert.deepEqual(w.record(), { alpha: 3, beta: 2 }, "a rewrite that did not help debits the class");

  w.plan(better);
  w.rewrite(better.task, { "docs/better.md": hard(2) });
  const next = (await w.pass())!;
  assert.equal(next.task.files![0], "docs/better.md", "an improved file may be filed again, at its new measurements");
  assert.deepEqual(readMeasuredRewrites(w.stateDir).map(({ file, improved }) => [file, improved]), [["docs/stuck.md", false], ["docs/better.md", true]]);
  assert.deepEqual(w.record(), { alpha: 4, beta: 2 }, "each rewrite is scored once");

  // Back at the measurements it was first filed for, the text is not filed either; at new ones it is.
  w.plan(next);
  w.commit({ "docs/stuck.md": hard(20) }, "docs: undo");
  assert.equal(await w.pass(), undefined);
  w.commit({ "docs/stuck.md": hard(21) }, "docs: grow");
  assert.equal((await w.pass())!.task.origin, "plain-language:documents:docs/stuck.md#long0-capitals21-glossary0");
});

test("W1-T12044 criterion 3: only a source file's comments are measured, and a rewrite whose file is gone from main gives no verdict", async (t) => {
  const w = world(t, { "docs/gone.md": hard(8), "src/code.ts": comment(6), "docs/other.md": hard(2) });
  const gone = (await w.pass())!;
  w.plan(gone);
  w.remove("docs/gone.md", gone.task);
  const code = (await w.pass())!;
  assert.equal(code.task.origin, "plain-language:code-comments:src/code.ts#long0-capitals6-glossary0");
  assert.deepEqual(w.record(), { alpha: 3, beta: 1 }, "no verdict, no score");
  w.plan(code);
  w.rewrite(code.task, { "src/code.ts": `${comment(1)}export const text = "${hard(9)}";\n` });
  assert.equal((await w.pass())!.task.files![0], "docs/other.md");
  assert.deepEqual(readMeasuredRewrites(w.stateDir).map(({ file, after, improved }) => ({ file, after, improved })), [
    { file: "docs/gone.md", after: null, improved: null },
    { file: "src/code.ts", after: { longSentences: 0, capitalWords: 1, avoidedWords: 0 }, improved: true },
  ]);
});

test("W1-T12044 criterion 4: the self flow pass runs the gardener each day, and a managed repository's pass never does", async (t) => {
  const w = world(t, { "docs/a.md": hard(9) });
  const flow = (shadow: boolean) => flowGardenPass(w.deps(), "acme", "remudero", w.mint, { shadow, readJson: async () => ({ workflow_runs: [] }) });
  await flow(true)();
  assert.equal(w.landed.length, 0);
  const pass = flow(false);
  assert.equal(await pass.due(), true);
  await pass();
  assert.deepEqual(w.landed.map(({ task }) => task.files), [["docs/a.md"]]);
  const spec = plainLanguageGardenSpec(w.deps(), { mintTaskId: w.mint });
  assert.equal(gardenPassDue(spec, { ...w.deps(), clock: fixedClock(START + DAY) }), true, "the next day it looks again");

  w.box.now += DAY;
  writeFileSync(join(w.stateDir, "plain-language-rewrites.json"), "{}");
  await flow(false)();
  assert.match(String(w.logs.find(({ step }) => step === "plain-language.gardener_failed")?.fields.error), /record of measured rewrites is unreadable/);
});
