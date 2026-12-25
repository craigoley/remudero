// W1-T16838: a red plan lint main also carries does not hold a task-file landing whose own records lint clean.
// The plan lint of a catalog that lives apart from its code fails on every tree while one old record differs between
// the two catalogs, so the landing waited for a main move that could not clear it. Criterion 1 runs the whole path as
// an ops instance does: the real preflight and the real lints, over an ops checkout and this repository as its code
// root, with only the checks that read GitHub stubbed. The other tests fake the preflight verdict, never the lint.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { landTaskFilesAsync, onlyEndsAHold, ownRecordLintOf, type LandTaskFilesOpts, type TaskFileInput } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { planPrPreflightAtCommitAsync, type PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
type Preflight = NonNullable<LandTaskFilesOpts["planPrPreflight"]>;
const A = "W1-T9400001";
const B = "W1-T9400002";
const pathOf = (id: string): string => `plan/tasks.d/${id}-fixture.yaml`;

/** A record the changed-record lint passes; `proof` is the one field a test breaks. */
const record = (id: string, note: string, { proof = "unit test: test/held.test.ts", dependsOn = [] as string[] } = {}): string => [
  `- id: ${id}`, `  title: "own record fixture ${id}"`, "  repo: remudero", `  depends_on: [${dependsOn.join(", ")}]`, "  type: implement",
  "  design: |", "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve", "  verify: auto",
  "  priority: 1", "  risk: low", "  status: queued", "  attempts: 0", "  budget_usd: 1",
  '  origin: "test-fixture:own-record"', "  files: [src/lib/held.ts, test/held.test.ts]", `  note: ${JSON.stringify(note)}`,
  "  acceptance:", '    - claim: "the fixture proof is resolvable"', `      proof: ${JSON.stringify(proof)}`, "",
].join("\n");
const inputOf = (id: string, content: string) => ({ relPath: pathOf(id), content, claim: `${id} carries its edit`, proof: `grep: edited ${id} in ${pathOf(id)}` });
const clean = (id: string, dependsOn: string[] = []) => inputOf(id, record(id, `edited ${id}`, { dependsOn }));
const broken = (id: string) => inputOf(id, record(id, `edited ${id}`, { proof: "it works" }));

function put(root: string, rel: string, text: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

/** Two ids this repository's own plan holds, read from it so neither can go stale. */
function publicIds(): [string, string] {
  const ids = readdirSync(join(REPO_ROOT, "plan", "tasks.d")).sort()
    .flatMap((f) => /^- id: (W1-T\d+)$/m.exec(readFileSync(join(REPO_ROOT, "plan", "tasks.d", f), "utf8"))?.[1] ?? []);
  assert.ok(ids.length >= 2, "this repository's plan holds at least two records");
  return [ids[0]!, ids[1]!];
}

let fixtures = 0;

/** An origin that holds A, B and `mainRecords`, the checkout a landing runs in, and an instance root around both. */
function fixture(t: TestContext, { mainRecords = {}, loads = true }: { mainRecords?: Record<string, string>; loads?: boolean } = {}) {
  const stateRoot = ownedFixtureDir(t, "w1-t16838-instance").dir;
  const origin = gitRepo({ scope: t, bare: true, kind: "w1-t16838-origin" });
  const author = gitRepo({ scope: t, cloneFrom: origin.dir, kind: "w1-t16838-author" });
  if (loads) put(author.dir, "plan/tasks.yaml", "[]\n");
  for (const id of [A, B]) put(author.dir, pathOf(id), record(id, "as filed"));
  for (const [id, text] of Object.entries(mainRecords)) put(author.dir, pathOf(id), text);
  // Verdicts are cached by tree for the process's life, so each fixture's tree is its own.
  const moveMain = (): void => {
    put(author.dir, "README.md", `fixture ${process.pid}-${++fixtures}\n`);
    author.git("add", "-A");
    author.git("commit", "-qm", "main moves");
    author.git("push", "--quiet", "origin", "HEAD:refs/heads/main");
  };
  moveMain();
  const checkout = join(stateRoot, "repos", "ops");
  mkdirSync(dirname(checkout), { recursive: true });
  execFileSync("git", ["clone", "--quiet", origin.dir, checkout]);

  const rows: Row[] = [];
  const opened: string[] = [];
  const mainSha = (): string => origin.git("rev-parse", "refs/heads/main");
  const land = (inputs: TaskFileInput[], planPrPreflight: Preflight, extra: Partial<LandTaskFilesOpts> = {}) =>
    withLiveWritesAllowed(() => landTaskFilesAsync(checkout, inputs, {
      stateRoot,
      targetRepository: { owner: "acme", repo: "ops" },
      log: (step, fields) => void rows.push({ step, ...fields }),
      gh: (args) => {
        if (args[1] !== "create") return args[1] === "list" ? "[]" : "{}";
        opened.push(args[args.indexOf("--body") + 1]!);
        return `https://github.com/acme/ops/pull/${9400 + opened.length}`;
      },
      planPrPreflight,
      ...extra,
    }));
  return {
    stateRoot, checkout, opened, mainSha, moveMain, land,
    rowsOf: (step: string) => rows.filter((r) => r.step === step),
    refusedCopy: (id: string) => join(stateRoot, "state", "task-files-landing-refused", pathOf(id)),
    landedFiles: (): string[] => {
      const branch = origin.git("for-each-ref", "--format=%(refname)", "refs/heads").split("\n").find((r) => r.includes("task-files-landing"));
      return branch === undefined ? [] : origin.git("diff", "--name-only", "refs/heads/main", branch).split("\n").filter(Boolean).sort();
    },
  };
}

/** Make this process an ops instance whose plan destination is the fixture's checkout. */
function asOpsInstance(t: TestContext, stateRoot: string): void {
  const home = ownedFixtureDir(t, "w1-t16838-home").dir;
  put(home, ".config/remudero/config.json", JSON.stringify({ root: stateRoot }));
  put(stateRoot, "state/plan-destination.json", JSON.stringify({ repository: "acme/ops", kinds: ["task"] }));
  const before = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (before === undefined) delete process.env.HOME;
    else process.env.HOME = before;
  });
}
const GREEN: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
const redOn = (check: "lint-plan" | "shard-census" | "proof-discrimination" | "task-id-existence"): PlanPrPreflightResult =>
  ({ ok: false, failures: [{ check, firstLine: `main's own ${check} red` }], unreadable: [] });

test("W1-T16838 criterion 1: a landing whose plan lint fails only on a record main fails identically lands, its own records linted against main", async (t) => {
  const [old, dependency] = publicIds();
  const f = fixture(t, { mainRecords: { [old]: record(old, "the ops catalog's other bytes") } });
  asOpsInstance(t, f.stateRoot);
  const stub = async () => ({ status: 0, output: "" });
  const verdicts: Array<{ onMain: boolean; result: PlanPrPreflightResult }> = [];
  // The dependency is a record only the code root holds: an own-record lint without the code root cannot load this plan.
  const result = await f.land([clean(A, [dependency])], async (sha, pr) => {
    const verdict = await planPrPreflightAtCommitAsync(f.checkout, sha, pr, { taskIdExistence: stub, shardCensus: stub, checkProof: async () => 0 });
    verdicts.push({ onMain: sha === f.mainSha(), result: verdict });
    return verdict;
  });
  assert.deepEqual(verdicts.map((v) => [v.onMain, v.result.failures.map((x) => [x.check, x.task_ids])]),
    [[false, [["lint-plan", [old]]]], [true, [["lint-plan", [old]]]]], "the landing and main carry the one same red");
  assert.deepEqual([result.error, result.refused, result.setAside], [undefined, [], []]);
  assert.deepEqual([result.landed, f.landedFiles(), f.opened.length], [[pathOf(A)], [pathOf(A)], 1]);
  assert.deepEqual(f.rowsOf("task_files_landing.opened")[0]!.main_red_passed, { main_sha: f.mainSha(), checks: ["lint-plan"] });
});

test("W1-T16838 criterion 2: a landing whose own changed record fails the lint is refused and that record alone is set aside", async (t) => {
  await t.test("refused when it is staged, for its own violation and not main's", async (t) => {
    const f = fixture(t);
    const result = await f.land([broken(A)], async () => redOn("lint-plan"));
    const [refused] = result.refused;
    assert.equal(refused!.path, pathOf(A));
    assert.equal(refused!.mainRed, false, "the record's own red waits for no main move");
    assert.match(refused!.reason, new RegExp(`^the plan preflight refused it: \\[lint-plan\\] ✗ ${A}: \\d+ violation`));
    assert.deepEqual(refused!.failures!.map((x) => x.task_ids), [[A]]);
    assert.deepEqual(refused!.rules, ["lint-plan"], "the refusal is remembered as the record's own");
    assert.deepEqual([result.landed, f.landedFiles(), f.opened], [[], [], []]);
  });

  await t.test("a violation main's copy of the record already carries: refused as main's red too, and set aside once it waits", async (t) => {
    const f = fixture(t, { mainRecords: { [A]: record(A, "as filed", { proof: "it works" }) } });
    const refused = (await f.land([broken(A)], async () => redOn("lint-plan"))).refused;
    assert.deepEqual(refused.map((r) => [r.path, r.mainRed, r.rules, r.failures!.map((x) => x.task_ids)]), [[pathOf(A), true, undefined, [[A]]]]);
    f.moveMain(); // a new tree, so the refusal above is not answered from memory
    await f.land([broken(A)], async () => GREEN, { stageOnly: true });
    f.moveMain();
    const result = await f.land([], async () => redOn("lint-plan"));
    assert.deepEqual([result.setAside.map((s) => s.path), result.waiting, result.error], [[pathOf(A)], [], undefined]);
    assert.ok(existsSync(f.refusedCopy(A)));
  });

  await t.test("an atomic landing with one such record is refused whole, for that record", async (t) => {
    const f = fixture(t);
    const result = await f.land([clean(A), broken(B)].map((input) => ({ ...input, atomicGroup: "split" })), async () => redOn("lint-plan"));
    assert.deepEqual(result.refused.map((r) => [r.path, r.mainRed, r.failures!.map((x) => x.task_ids)]), [[pathOf(A), false, [[B]]], [pathOf(B), false, [[B]]]]);
    assert.deepEqual([result.waiting, f.opened], [[], []]);
  });

  await t.test("set aside from the waiting batch, and the other record lands", async (t) => {
    const f = fixture(t);
    const waited = await f.land([clean(A), broken(B)], async () => GREEN, { stageOnly: true });
    assert.deepEqual(waited.waiting, [pathOf(A), pathOf(B)]);
    f.moveMain(); // each waiting file is tested again on the new main, which is red
    const both = { ...GREEN, ok: false, failures: [...redOn("lint-plan").failures, ...redOn("shard-census").failures] };
    const result = await f.land([], async () => both);
    assert.deepEqual(result.setAside.map((s) => [s.path, s.mainRed, s.mainSha]), [[pathOf(B), false, f.mainSha()]]);
    assert.match(result.setAside[0]!.reason, new RegExp(`^the plan preflight refused it: \\[lint-plan\\] ✗ ${B}: `));
    assert.deepEqual(f.rowsOf("task_files_landing.set_aside").map((r) => r.path), [pathOf(B)]);
    assert.equal(readFileSync(f.refusedCopy(B), "utf8"), broken(B).content, "the refused bytes are kept for a person");
    assert.deepEqual([result.landed, f.landedFiles()], [[pathOf(A)], [pathOf(A)]]);
    assert.deepEqual(f.rowsOf("task_files_landing.opened")[0]!.main_red_passed, { main_sha: f.mainSha(), checks: ["lint-plan", "shard-census"] });
  });
});

test("W1-T16838 criterion 3: invariant:non-lint-reds-unchanged — any other red, or a probe of main that cannot run, is decided as before", async (t) => {
  const both = { ...redOn("lint-plan"), failures: [...redOn("lint-plan").failures, ...redOn("task-id-existence").failures] };
  for (const [name, red] of [
    ["proof-discrimination, red on main too", redOn("proof-discrimination")],
    ["task-id-existence, red on main too", redOn("task-id-existence")],
    ["a lint red beside a red of another check", both],
  ] as const) {
    await t.test(`${name}, is the file's own red`, async (t) => {
      const f = fixture(t);
      const result = await f.land([clean(A)], async () => red);
      assert.deepEqual(result.refused.map((r) => [r.path, r.mainRed, r.failures]), [[pathOf(A), false, red.failures]]);
      assert.deepEqual([result.landed, f.opened], [[], []]);
    });
  }

  await t.test("a lint red main does not share is the file's own", async (t) => {
    const f = fixture(t);
    const result = await f.land([clean(A)], async (sha) => sha === f.mainSha() ? GREEN : redOn("lint-plan"));
    assert.deepEqual(result.refused.map((r) => [r.mainRed, r.failures]), [[false, redOn("lint-plan").failures]]);
  });

  await t.test("a probe of main that throws leaves the red the file's own and names the cause", async (t) => {
    const f = fixture(t);
    const result = await f.land([clean(A)], async (sha) => {
      if (sha === f.mainSha()) throw new Error("main could not be probed");
      return redOn("lint-plan");
    });
    assert.deepEqual(result.refused.map((r) => [r.mainRed, r.mainRedProbeError]), [[false, "main could not be probed"]]);
    assert.deepEqual(f.opened, []);
  });

  await t.test("own records that cannot be linted wait behind a red main, and the row says why", async (t) => {
    const f = fixture(t, { loads: false });
    await f.land([clean(A)], async () => GREEN, { stageOnly: true });
    f.moveMain();
    const result = await f.land([], async () => redOn("lint-plan"));
    assert.deepEqual([result.setAside, result.landed, result.waiting], [[], [], [pathOf(A)]]);
    assert.match(result.error!, new RegExp(`^origin/main is red at ${f.mainSha()}, so no file was set aside and the landing waits for main to move; its own records could not be linted: ### rmd lint-plan: `));
    assert.ok(!result.error!.includes("plan-pr-preflight-"), "the cause names no path that changes on each pass");
    assert.equal(existsSync(f.refusedCopy(A)), false);
  });

  await t.test("own records that cannot be read for the lint wait the same way", async (t) => {
    const f = fixture(t);
    await f.land([clean(A)], async () => GREEN, { stageOnly: true });
    f.moveMain();
    const git: NonNullable<LandTaskFilesOpts["git"]> = (args, o) => {
      if (args[0] === "cat-file") throw new Error("the object store is unreadable");
      return execFileSync("git", ["-C", f.checkout, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: o?.env ?? process.env });
    };
    const result = await f.land([], async () => redOn("lint-plan"), { git });
    assert.deepEqual([result.setAside, result.landed, result.waiting], [[], [], [pathOf(A)]]);
    assert.match(result.error!, /waits for main to move; its own records could not be linted: the object store is unreadable$/);
  });

  await t.test("a landing commit that cannot be materialized for the lint waits the same way", async (t) => {
    const f = fixture(t);
    await f.land([clean(A)], async () => GREEN, { stageOnly: true });
    f.moveMain();
    // A worktree registry that is a file refuses every `git worktree add` in this checkout.
    writeFileSync(join(f.checkout, ".git", "worktrees"), "not a directory\n");
    const result = await f.land([], async () => redOn("lint-plan"));
    assert.deepEqual([result.setAside, result.landed, result.waiting], [[], [], [pathOf(A)]]);
    assert.match(result.error!, /; its own records could not be linted: \S/);
  });
});

test("the own-record lint report is read by record, and a report with no result is never clean", () => {
  const summary = "rmd lint-plan: 1 task(s) checked (1 new/changed vs abc) — 1 failing, 0 warning(s)";
  const ids = new Set([A]);
  const OLD = "ZZ-T1";
  const conflict = (id: string): string => `✗ ${id}: the plan repository and the code root hold different bytes for this id: a and b`;
  assert.deepEqual(ownRecordLintOf(0, summary, ids), { ran: true, failures: [] });
  assert.deepEqual(ownRecordLintOf(1, [conflict(OLD), "✗ plan/policy.yaml: bad row", summary].join("\n"), ids), { ran: true, failures: [] });
  assert.deepEqual(ownRecordLintOf(1, [conflict(OLD), conflict(A), summary].join("\n"), ids),
    { ran: true, failures: [{ check: "lint-plan", firstLine: conflict(A), lines: [conflict(A)], task_ids: [A] }], onMain: true });
  const rows = [`✗ ${B}: 1 violation(s)`, "    [sizing] too large", `  ⚠ ${B}: [title] a warning`, conflict(OLD), summary];
  assert.deepEqual(ownRecordLintOf(1, rows.join("\n"), ids),
    { ran: true, failures: [{ check: "lint-plan", firstLine: rows[0]!, lines: [rows[0]!, "[sizing] too large"], task_ids: [B] }], onMain: false });
  const onBase = (base: number) => ownRecordLintOf(1, [`✗ ${A}: 2 violation(s) (${base} pre-existing on base abc)`, summary].join("\n"), ids);
  assert.deepEqual([onBase(2), onBase(1)].map((r) => r.ran && r.onMain), [true, false], "one violation main does not carry is the landing's");
  assert.deepEqual(ownRecordLintOf(0, "", ids), { ran: false, reason: "lint-plan exited 0 with no result it could name" });
  assert.deepEqual(ownRecordLintOf(1, summary, ids), { ran: false, reason: "lint-plan exited 1 with no result it could name" });
  assert.deepEqual(ownRecordLintOf(null, summary, ids), { ran: false, reason: "lint-plan exited null with no result it could name" });
  assert.deepEqual(ownRecordLintOf(2, "### rmd lint-plan: no plan", ids), { ran: false, reason: "### rmd lint-plan: no plan" });
});

// W1-T18564: the ops gate files a title with two commas as a warning, and the review's lint blocks it. On 2026-12-24 that
// refused the end of W1-T18542's hold twice, for wording main already held.
const WORDY = "unit test: a pair stopped by an error, or already built, leaves a row";
const HOLD = '  dispatch_hold: true  # built by hand\n  dispatch_hold_until: ["remudero#100"]\n';
const held = (id: string, proof = WORDY): string => record(id, "as filed", { proof }).replace("  status: queued\n", `  status: queued\n${HOLD}`);
const ended = (text: string): string => text.replace(HOLD, '  hold_released: "every condition is met"\n');
/** The landing's own tree is red in the lint, and main alone is green: the lint without a base judges changed records only. */
const redOffMain = (f: ReturnType<typeof fixture>): Preflight => async (sha) => sha === f.mainSha() ? GREEN : redOn("lint-plan");

test("W1-T18564 criterion 1: an edit that only ends a hold lands although main's copy of the record already fails the lint", async (t) => {
  for (const [name, preflight] of [["main alone is green", redOffMain], ["main alone is red too", () => async () => redOn("lint-plan")]] as const) {
    await t.test(name, async (t) => {
      const f = fixture(t, { mainRecords: { [A]: held(A) } });
      const result = await f.land([inputOf(A, ended(held(A)))], preflight(f));
      assert.deepEqual([result.refused, result.setAside, result.error], [[], [], undefined]);
      assert.deepEqual([result.landed, f.landedFiles()], [[pathOf(A)], [pathOf(A)]]);
      assert.deepEqual(f.rowsOf("task_files_landing.opened")[0]!.hold_end_passed, { main_sha: f.mainSha(), task_ids: [A] });
    });
  }
  await t.test("beside a clean edit of another record, both land in one pull request", async (t) => {
    const f = fixture(t, { mainRecords: { [A]: held(A) } });
    // As the real lint does, this one judges the records a commit changes: B alone is clean.
    const result = await f.land([inputOf(A, ended(held(A))), clean(B)], async (sha) =>
      execFileSync("git", ["-C", f.checkout, "show", `${sha}:${pathOf(A)}`], { encoding: "utf8" }).includes("hold_released") ? redOn("lint-plan") : GREEN);
    assert.deepEqual([result.refused, result.landed, f.opened.length], [[], [pathOf(A), pathOf(B)], 1]);
  });
});

test("W1-T18564 criterion 2: any other change beside the hold and any finding main does not carry are refused as before", async (t) => {
  const changes: Array<[string, string, (text: string) => string]> = [
    ["a changed file list", WORDY, (text) => text.replace("[src/lib/held.ts, test/held.test.ts]", "[src/lib/held.ts, src/lib/other.ts, test/held.test.ts]")],
    ["a changed criterion", WORDY, (text) => text.replace("the fixture proof is resolvable", "the fixture proof is resolvable twice")],
    ["a changed proof", WORDY, (text) => text.replace("leaves a row", "leaves two rows")],
    ["a new finding", "unit test: test/held.test.ts", (text) => text.replace("unit test: test/held.test.ts", WORDY)],
  ];
  for (const [name, proof, change] of changes) {
    await t.test(name, async (t) => {
      const main = held(A, proof);
      const f = fixture(t, { mainRecords: { [A]: main } });
      const edit = change(ended(main));
      assert.notEqual(edit, ended(main), "the edit changes more than the hold");
      const result = await f.land([inputOf(A, edit)], redOffMain(f));
      assert.deepEqual([result.refused.map((r) => r.path), result.landed, f.opened], [[pathOf(A)], [], []]);
    });
  }
  await t.test("another check's red", async (t) => {
    for (const check of ["shard-census", "proof-discrimination"] as const) {
      const f = fixture(t, { mainRecords: { [A]: held(A) } });
      const result = await f.land([inputOf(A, ended(held(A)))], async (sha) => sha === f.mainSha() ? GREEN : redOn(check));
      assert.deepEqual(result.refused.map((r) => [r.path, r.failures]), [[pathOf(A), redOn(check).failures]]);
    }
  });
  await t.test("the end of a hold on a record the lint finds clean: the red has another cause", async (t) => {
    const main = held(A, "unit test: test/held.test.ts");
    const f = fixture(t, { mainRecords: { [A]: main } });
    const result = await f.land([inputOf(A, ended(main))], redOffMain(f));
    assert.deepEqual(result.refused.map((r) => [r.path, r.failures]), [[pathOf(A), redOn("lint-plan").failures]]);
  });
  await t.test("a record that differs from the code root's copy of the id: the edit can be what made them differ", async (t) => {
    const [id] = publicIds();
    const f = fixture(t, { mainRecords: { [id]: held(id) } });
    asOpsInstance(t, f.stateRoot);
    const result = await f.land([inputOf(id, ended(held(id)))], redOffMain(f));
    assert.deepEqual([result.refused.map((r) => r.path), result.landed], [[pathOf(id)], []]);
    assert.match(result.refused[0]!.reason, /hold different bytes for this id/);
  });
});

test("W1-T18887 criterion 1: a red the landing passes leaves a row of its own name and no refusal row", async (t) => {
  await t.test("the end of a hold", async (t) => {
    const f = fixture(t, { mainRecords: { [A]: held(A) } });
    const result = await f.land([inputOf(A, ended(held(A)))], redOffMain(f));
    assert.deepEqual([result.landed, f.rowsOf("plan_pr.preflight_refused")], [[pathOf(A)], []]);
    const [passed, ...more] = f.rowsOf("task_files_landing.red_passed");
    assert.deepEqual([passed!.hold_end_passed, passed!.main_red_passed, passed!.failures, more],
      [{ main_sha: f.mainSha(), task_ids: [A] }, undefined, redOn("lint-plan").failures, []]);
  });
  await t.test("a red that is main's own, beside a check that could not run", async (t) => {
    const f = fixture(t);
    const unreadable: PlanPrPreflightResult["unreadable"] = [{ check: "shard-census", firstLine: "the census could not run" }];
    const result = await f.land([clean(A)], async () => ({ ...redOn("lint-plan"), unreadable }));
    assert.deepEqual([result.landed, f.rowsOf("plan_pr.preflight_refused")], [[pathOf(A)], []]);
    assert.deepEqual(f.rowsOf("task_files_landing.red_passed").map((r) => [r.main_red_passed, r.hold_end_passed]),
      [[{ main_sha: f.mainSha(), checks: ["lint-plan"] }, undefined]]);
    assert.deepEqual(f.rowsOf("plan_pr.preflight_unreadable").map((r) => r.unreadable), [unreadable], "what could not be read is still on record");
  });
});

test("W1-T18887 criterion 2: a filing that stays refused leaves the refusal row it left before", async (t) => {
  const f = fixture(t);
  const result = await f.land([broken(A)], async () => redOn("lint-plan"));
  assert.deepEqual([result.refused.map((r) => r.path), f.rowsOf("task_files_landing.red_passed")], [[pathOf(A)], []]);
  assert.deepEqual(f.rowsOf("plan_pr.preflight_refused").map((r) => r.failures), [redOn("lint-plan").failures]);
});

test("W1-T18564: only a hold that goes counts as the end of a hold", () => {
  const main = held(A);
  assert.equal(onlyEndsAHold(main, ended(main)), true);
  assert.equal(onlyEndsAHold(main, main), false, "the hold is still there");
  assert.equal(onlyEndsAHold(ended(main), ended(main)), false, "there was no hold to end");
  assert.equal(onlyEndsAHold(main, ended(main) + ended(held(B))), false, "a second record came with it");
  assert.equal(onlyEndsAHold("not a list", ended(main)), false);
});
