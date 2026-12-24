// W1-T17810: a managed repository with no plan-lint script of its own is linted by the fleet's lint before a landing pushes to it.
// The refused record here is linted by a REAL lint-plan child, so the default launch is what is under test.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { landTaskFilesAsync, stagedTaskFiles } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import * as emitter from "#src/lib/plan-pr-emitter.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const GREEN = { status: 0, output: "" };
const OTHERS = { taskIdExistence: () => GREEN, shardCensus: () => GREEN, checkProof: () => 0 as const };
const OTHERS_ASYNC = { taskIdExistence: async () => GREEN, shardCensus: async () => GREEN, checkProof: async () => 0 as const };
const PR = { title: "chore(plan): file one task", body: "", fleetLint: true as const };
const GOOD = "WRECK-T9001";
const BAD = "WRECK-T9002";
/** Its own record: a green verdict is remembered by tree, so a tree another test landed would not be asked about again. */
const HELD = "WRECK-T9003";
const pathOf = (id: string): string => `plan/tasks.d/${id}-fixture.yaml`;

/** One product task; `proof` decides whether the review's lint refuses it. */
const record = (id: string, proof: string): string => [
  `- id: ${id}`,
  `  title: "The wave counter shows the current wave (${id})"`,
  "  repo: wreckterra", "  type: implement", "  verify: auto", "  risk: low", "  priority: 1", "  depends_on: []",
  "  files:", "    - src/hud.ts", "    - test/hud.test.ts", "  status: queued", "  attempts: 0", "  origin: operator",
  '  rationale: "OBSERVED: the counter stays at wave one."',
  '  design: "NO-INVARIANTS: the counter is new."',
  "  acceptance:", '    - claim: "the counter shows the current wave"', `      proof: "${proof}"`, "",
].join("\n");
const goodRecord = record(GOOD, "unit test: the counter shows the current wave");
const heldRecord = record(HELD, "unit test: the counter shows the current wave");
/** A bare identifier names no declaration, call or file role: the rule that refused wreckterra 109 after its push. */
const badRecord = record(BAD, "grep: waveCounter in src/hud.ts");
const SEED = { "plan/tasks.yaml": "[]\n", "src/hud.ts": "export const hud = 1;\n", "README.md": "a product\n" };

function productTree(t: TestContext, files: Record<string, string>, seed: Record<string, string> = SEED) {
  const repo = gitRepo({ kind: "w1-t17810-tree" });
  t.after(() => repo.cleanup());
  const write = (all: Record<string, string>): void => {
    for (const [rel, text] of Object.entries(all)) {
      mkdirSync(dirname(join(repo.dir, rel)), { recursive: true });
      writeFileSync(join(repo.dir, rel), text);
    }
    repo.git("add", ...Object.keys(all));
  };
  write(seed);
  repo.git("commit", "-q", "-m", "chore: seed");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  if (Object.keys(files).length > 0) write(files);
  repo.git("commit", "-q", "--allow-empty", "-m", "chore: file");
  return repo;
}

function landing(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "w1-t17810-landing");
  const { origin, clone } = originWithClone(join(root, "wreckterra"), { scope: t, seed: SEED });
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const opened: string[] = [];
  const land = (id: string, content: string, planPrPreflight?: Parameters<typeof landTaskFilesAsync>[2]["planPrPreflight"]) =>
    withLiveWritesAllowed(() => landTaskFilesAsync(clone.dir, [{
      relPath: pathOf(id), content, claim: `${id} is filed`, proof: `grep: id: ${id} in ${pathOf(id)}`, newFile: true,
    }], {
      stateRoot: root,
      planPrPreflight: planPrPreflight ??
        ((sha, pr) => emitter.planPrPreflightAtCommitAsync(clone.dir, sha, pr, OTHERS_ASYNC)),
      log: (step, extra) => void rows.push({ step, ...extra }),
      gh: (args) => {
        if (args[0] === "pr" && args[1] === "create") { opened.push(args.join(" ")); return "https://github.com/acme/wreckterra/pull/1"; }
        return "[]";
      },
    }));
  return { root, rows, opened, land, branches: () => origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads").trim().split("\n") };
}

test("W1-T17810 criterion 1: a tree without the lint script is linted by the fleet's own lint and its refused record is set aside", async (t) => {
  const bad = productTree(t, { [pathOf(BAD)]: badRecord });
  const read = await emitter.planPrPreflightAsync({ cwd: bad.dir, ...PR }, OTHERS_ASYNC);
  assert.equal(read.ok, false, "a record the review would refuse is refused here");
  assert.deepEqual(read.failures.map((f) => f.check), ["lint-plan"]);
  assert.match(read.failures[0]!.lines!.join("\n"), /grep-proof-bare-identifier/);
  assert.deepEqual(read.failures[0]!.task_ids, [BAD]);
  assert.deepEqual(emitter.planPrPreflight({ cwd: bad.dir, ...PR }, OTHERS).failures.map((f) => f.task_ids), [[BAD]], "the synchronous form reads the same");

  const f = landing(t);
  const refused = await f.land(BAD, badRecord);
  assert.match(refused.refused[0]!.reason, /grep-proof-bare-identifier/);
  assert.deepEqual([refused.pushed, f.opened, f.branches()], [false, [], ["main"]], "nothing is pushed");
  const landed = await f.land(GOOD, goodRecord);
  assert.deepEqual([landed.pushed, landed.landed, f.opened.length], [true, [pathOf(GOOD)], 1], "a record the lint accepts lands");
});

test("W1-T17810 criterion 2: a lint that cannot run holds the landing with one row that names the cause", async (t) => {
  // The changed record is not a plan: the lint child ends with no summary, which is no verdict.
  const broken = productTree(t, { "plan/tasks.yaml": "{ not a plan\n" });
  const read = await emitter.planPrPreflightAsync({ cwd: broken.dir, ...PR }, OTHERS_ASYNC);
  assert.deepEqual([read.failures, read.timedOut?.map((f) => [f.check, f.couldNotRun])], [[], [["lint-plan", true]]]);
  assert.match(read.timedOut![0]!.firstLine, /the fleet's own plan lint could not run on this tree \(.+\)/);
  assert.ok(!read.timedOut![0]!.firstLine.includes(broken.dir), "the cause does not name the pass's own tree");
  assert.deepEqual(emitter.planPrPreflight({ cwd: broken.dir, ...PR }, OTHERS).timedOut, read.timedOut);
  const noBase = productTree(t, {});
  noBase.git("update-ref", "-d", "refs/remotes/origin/main");
  for (const result of [await emitter.planPrPreflightAsync({ cwd: noBase.dir, ...PR }, OTHERS_ASYNC), emitter.planPrPreflight({ cwd: noBase.dir, ...PR }, OTHERS)]) {
    assert.match(result.timedOut?.[0]?.firstLine ?? "", /could not run on this tree/, "no merge base is no verdict either");
  }
  const logged: string[] = [];
  assert.equal(emitter.planPrPreflightAllows(read, { lane: "x", branch: "y", log: (step) => void logged.push(step) }), false, "the push waits");
  assert.deepEqual(logged, ["plan_pr.preflight_unreadable"], "it is not recorded as a spent budget");

  const f = landing(t);
  const held = (cause: string) => async () => ({ ok: true, failures: [], unreadable: [], timedOut: [{ check: "lint-plan" as const, firstLine: cause, couldNotRun: true as const }] });
  const waits = () => f.rows.filter((row) => row.step === "task_files_landing.waiting").map((row) => row.reason);
  for (const cause of ["cause A", "cause A", "cause B"]) {
    const result = await f.land(HELD, heldRecord, held(cause));
    assert.deepEqual([result.refused[0]?.timedOut, result.setAside, result.pushed], [true, [], false]);
  }
  assert.deepEqual(waits(), ["[lint-plan] cause A, so the file was not staged", "[lint-plan] cause B, so the file was not staged"], "one row for each change of cause");
  assert.deepEqual([f.opened, f.branches(), stagedTaskFiles(f.root)], [[], ["main"], []]);
  let asked = 0;
  const result = await f.land(HELD, heldRecord, async () => asked++ === 0 ? { ok: true, failures: [], unreadable: [] } : held("cause C")());
  if (asked > 1) assert.match(String(result.error), /\[lint-plan\] cause C, so the landing waits/);
});

test("W1-T17810 criterion 3: a tree with its own lint script and a plan destination with a code root keep their launch", async (t) => {
  const own = productTree(t, { [pathOf(BAD)]: badRecord }, { ...SEED, "scripts/lint-plan-precheck.mjs": 'console.log("own script");\n' });
  assert.deepEqual(await emitter.planPrPreflightAsync({ cwd: own.dir, ...PR }, OTHERS_ASYNC), { ok: true, failures: [], unreadable: [] }, "its own script's answer stands");
  assert.deepEqual(emitter.planPrPreflight({ cwd: own.dir, ...PR }, OTHERS), { ok: true, failures: [], unreadable: [] });

  const { dir: codeRoot } = ownedFixtureDir(t, "w1-t17810-code-root");
  writeFileSync(join(codeRoot, "package.json"), JSON.stringify({ scripts: { "lint-plan:fast": "node lint.mjs" } }));
  writeFileSync(join(codeRoot, "lint.mjs"), 'console.log("\\u2717 " + process.argv.slice(2).join(" ")); process.exit(1);\n');
  const ops = productTree(t, { [pathOf(GOOD)]: goodRecord });
  const read = await emitter.planPrPreflightAsync({ cwd: ops.dir, ...PR, codeRoot }, OTHERS_ASYNC);
  assert.match(read.failures[0]!.firstLine, /--repo-root .+ --code-root /, "the code root's configured lint ran");

  const { fleetLint: _asked, ...unasked } = PR;
  const other = productTree(t, { [pathOf(BAD)]: badRecord });
  const left = await emitter.planPrPreflightAsync({ cwd: other.dir, ...unasked }, OTHERS_ASYNC);
  assert.deepEqual([left.ok, left.unreadable.map((f) => f.check)], [true, ["lint-plan"]], "a caller that is no landing reads as before");

  const planless = productTree(t, { "README.md": "changed\n" }, { "README.md": "a product\n" });
  const none = await emitter.planPrPreflightAsync({ cwd: planless.dir, ...PR }, OTHERS_ASYNC);
  assert.deepEqual([none.ok, none.timedOut, none.unreadable.map((f) => f.check)], [true, undefined, ["lint-plan"]], "a tree with no plan reads as before");
});
