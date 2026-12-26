/** W1-T13421: a fix round's push compiles its head on its own too, and refuses only a failure the round made. */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { defaultMergeProbeGit, fixPushTypecheckVerdict, mergedHeadTypechecks, typecheckPartialRepair, type MergedTypecheckPorts, type MergeProbeGit, type TypecheckRun } from "#src/lib/merge-probe.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { FixRoundPushError, pushFixRound, pushFixRoundPrechecked } from "#test/helpers/run-task-test.js";

const BRANCH = "run-T-ALONE-1";
const GOOD = "export const value: number = 1;\n";
const BAD = "export const value: number = 'BROKEN';\n";
const TSCONFIG = JSON.stringify({ compilerOptions: { target: "ES2022", module: "nodenext", moduleResolution: "nodenext", strict: true, types: [], noEmit: true }, include: ["*.ts"] });

/** A clone of a bare origin, on the PR branch, one good commit past main; that commit is published as the PR's head. */
function lane(t: TestContext) {
  const home = gitRepo({ kind: "head-alone", seedCommit: false, scope: t });
  const dir = join(home.dir, "wt");
  const { origin, clone } = originWithClone(dir, { scope: t, seed: { ".gitignore": "node_modules\n", "tsconfig.json": TSCONFIG, "main.ts": GOOD } });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  const commit = (file: string, text: string): string => {
    writeFileSync(join(dir, file), text);
    clone.git("add", "-A");
    clone.git("commit", "-qm", `write ${file}`);
    return clone.git("rev-parse", "HEAD");
  };
  /** Commit on main and publish it, then come back to the branch. */
  const moveMain = (file: string, text: string): string => {
    clone.git("checkout", "-q", "main");
    const sha = commit(file, text);
    clone.git("push", "-q", "origin", "main");
    clone.git("checkout", "-q", BRANCH);
    return sha;
  };
  clone.git("checkout", "-qb", BRANCH);
  const publish = (): void => void clone.git("push", "-q", "origin", BRANCH);
  const remote = (): string => origin.git("rev-parse", `refs/heads/${BRANCH}`);
  return { dir, git: clone.git, commit, moveMain, publish, remote };
}
type Lane = ReturnType<typeof lane>;

/** A stand-in compiler: BROKEN fails a file, and CLASH fails a tree that holds it in two files. `answers` replaces one tree's run. */
function compiler(answers: Record<string, TypecheckRun> = {}) {
  const trees: string[] = [];
  const typecheck: NonNullable<MergedTypecheckPorts["typecheck"]> = async (dir) => {
    trees.push(basename(dir));
    const answer = answers[basename(dir)];
    if (answer) return answer;
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => ({ f, text: readFileSync(join(dir, f), "utf8") }));
    const clash = files.filter((x) => x.text.includes("CLASH"));
    const bad = [...files.filter((x) => x.text.includes("BROKEN")), ...(clash.length > 1 ? clash : [])];
    return { status: bad.length > 0 ? 2 : 0, output: bad.map((x) => `${x.f}(1,1): error TS2322: broken\n`).join(""), timedOut: false };
  };
  return { trees, typecheck };
}

type Row = Record<string, unknown>;
async function push(fx: Lane, start: string | undefined, mergedTypecheck: MergedTypecheckPorts): Promise<{ refused?: FixRoundPushError; rows: Row[] }> {
  const rows: Row[] = [];
  const log = (step: string, extra?: Row): void => void rows.push({ step, ...extra });
  try {
    await withLiveWritesAllowed(() => pushFixRound(fx.dir, BRANCH, fx.git("rev-parse", "HEAD"), start, { mergedTypecheck, log }));
    return { rows };
  } catch (error) {
    if (!(error instanceof FixRoundPushError)) throw error;
    return { refused: error, rows };
  }
}

/** The two pushes a fix round makes: under a lease the harness holds, or, when the worker committed its own work, with none. */
for (const leased of [true, false]) {
  test(`W1-T13421 criterion 1: the real compiler refuses a head that contains main when the round's own commit broke it, and nothing is pushed (${leased ? "leased" : "no lease"})`, async (t) => {
    const fx = lane(t);
    const start = fx.commit("round.ts", GOOD);
    fx.publish();
    const head = fx.commit("round.ts", BAD);
    const rows: Row[] = [];
    // The production path: the prechecked push over the real pushFixRound, with no typecheck port.
    const refusal: unknown = await withLiveWritesAllowed(() => pushFixRoundPrechecked((step, extra) => rows.push({ step, ...extra }), fx.dir, BRANCH, head,
      { repo: "example-consumer", conflictMarkers: () => [] }, undefined, leased ? start : undefined)).then(() => undefined, (e: unknown) => e);
    assert.ok(refusal instanceof FixRoundPushError, `expected a named refusal, got ${String(refusal)}`);
    assert.deepEqual(refusal.refusal?.censuses, ["head-typecheck"]);
    assert.match(refusal.refusal!.text, /round\.ts\(1,14\): error TS2322/);
    assert.match(refusal.refusal!.text, new RegExp(start.slice(0, 9)));
    assert.equal(fx.remote(), start, "the remote still holds the head the round began from");
  });
}

test("W1-T13421 criterion 1: a later strike on top of a refused commit is judged against the published head, not that commit", async (t) => {
  const fx = lane(t);
  const start = fx.commit("round.ts", GOOD);
  fx.publish();
  fx.commit("round.ts", BAD); // the first strike's commit, refused and kept in the worktree
  fx.commit("more.ts", GOOD);
  const { refused } = await push(fx, undefined, { typecheck: compiler().typecheck });
  assert.deepEqual(refused?.refusal?.censuses, ["head-typecheck"]);
  assert.equal(fx.remote(), start);
  const fixed = fx.commit("round.ts", GOOD);
  assert.deepEqual(await push(fx, undefined, { typecheck: compiler().typecheck }), { rows: [] });
  assert.equal(fx.remote(), fixed);
});

test("W1-T13421 criterion 1: only a fix push compiles a head that contains main; the sweep's check still gets its skip", async (t) => {
  const fx = lane(t);
  const start = fx.commit("round.ts", GOOD);
  fx.commit("round.ts", BAD);
  const quiet = compiler();
  assert.deepEqual(await mergedHeadTypechecks(fx.dir, { typecheck: quiet.typecheck }), { outcome: "skipped", reason: "head contains main" });
  assert.deepEqual(quiet.trees, []);
  const fix = compiler();
  const result = await mergedHeadTypechecks(fx.dir, { typecheck: fix.typecheck, fixRound: { startSha: start } });
  assert.deepEqual(result, { outcome: "head_fails", mainSha: fx.git("rev-parse", "origin/main"), text: "round.ts(1,1): error TS2322: broken\n", origin: { round: true, startSha: start } });
  assert.deepEqual(fix.trees, ["head", "start"], "the start is compiled only once the head has failed");
});

test("W1-T13421: a head the round's preflight already passed is not compiled again, and any other head is", async (t) => {
  const fx = lane(t);
  let start = fx.commit("round.ts", GOOD);
  fx.publish();
  for (const treeish of ["HEAD", "HEAD^{tree}"]) { // a scope repair hands the preflight a tree, every other round a commit
    const head = fx.commit("round.ts", `${GOOD}// ${treeish}\n`);
    const checked = fx.git("rev-parse", treeish);
    assert.deepEqual(await typecheckPartialRepair(fx.dir, checked, { typecheck: compiler().typecheck }), { outcome: "passes" });
    const again = compiler();
    assert.deepEqual(await push(fx, start, { typecheck: again.typecheck }), { rows: [] });
    assert.deepEqual(again.trees, [], treeish);
    assert.equal(fx.remote(), head);
    start = head;
  }
  const broken = fx.commit("round.ts", BAD);
  assert.equal((await typecheckPartialRepair(fx.dir, broken, { typecheck: compiler().typecheck })).outcome, "fails");
  const judged = compiler();
  const { refused } = await push(fx, start, { typecheck: judged.typecheck });
  assert.deepEqual(refused?.refusal?.censuses, ["head-typecheck"]);
  assert.deepEqual(judged.trees, ["head", "start"], "a failed preflight is never taken for a pass");
});

test("W1-T13421 criterion 1: an operator-session round is judged against the pull request's head when it holds no lease", async (t) => {
  const fx = lane(t);
  const start = fx.commit("round.ts", GOOD);
  fx.publish();
  fx.commit("round.ts", BAD);
  await assert.rejects(pushFixRound(fx.dir, BRANCH, fx.git("rev-parse", "HEAD"), undefined, {
    mergedTypecheck: { typecheck: compiler().typecheck }, ownedSessionGuard: { prHeadSha: start, verifyOwnership: async () => undefined },
  }), (e: unknown) => e instanceof FixRoundPushError && e.refusal?.censuses[0] === "head-typecheck");
  assert.equal(fx.remote(), start);
});

test("W1-T13421 criterion 2: a head behind main that fails merged and on its own is refused when the round's starting head passes", async (t) => {
  for (const leased of [true, false]) {
    const fx = lane(t);
    const start = fx.commit("round.ts", GOOD);
    fx.publish();
    fx.commit("round.ts", BAD);
    fx.moveMain("other.ts", GOOD);
    const tsc = compiler();
    const { refused, rows } = await push(fx, leased ? start : undefined, { typecheck: tsc.typecheck });
    assert.deepEqual(refused?.refusal?.censuses, ["head-typecheck"]);
    assert.match(refused!.refusal!.text, /round\.ts\(1,1\): error TS2322/);
    assert.deepEqual(tsc.trees, ["tree", "head", "start"]);
    assert.deepEqual(rows, []);
    assert.equal(fx.remote(), start);
  }
});

test("W1-T13421 criterion 3: a head whose starting head fails too, or is not known, is pushed with a row that says so", async (t) => {
  const fx = lane(t);
  const start = fx.commit("round.ts", BAD);
  fx.publish();
  const head = fx.commit("round.ts", `${BAD}// still red\n`);
  const rows: Row[] = [];
  // The production path again, so the row is one the push really writes.
  await withLiveWritesAllowed(() => pushFixRoundPrechecked((step, extra) => rows.push({ step, ...extra }), fx.dir, BRANCH, head,
    { repo: "example-consumer", conflictMarkers: () => [] }, undefined, start));
  assert.equal(fx.remote(), head);
  const row = rows.find((r) => r.step === "fix.push_typecheck");
  assert.equal(row?.outcome, "head_fails");
  assert.equal(row?.head_sha, head);
  assert.equal(row?.reason, `the failure was there before the round: the head this round began from (${start.slice(0, 9)}) fails too`);
  assert.match(String(row?.errors), /round\.ts\(1,14\): error TS2322/);

  // Not known: the branch is not on the remote yet, or the remote cannot be read.
  const unread = (dir: string): MergeProbeGit => async (args) => args[0] === "ls-remote" ? { status: 128, stdout: "" } : defaultMergeProbeGit(dir)(args);
  for (const published of [false, true]) {
    const other = lane(t);
    other.commit("round.ts", GOOD);
    if (published) other.publish();
    const next = other.commit("round.ts", BAD);
    const tsc = compiler();
    const unknown = await push(other, undefined, { typecheck: tsc.typecheck, ...(published ? { git: unread(other.dir) } : {}) });
    assert.equal(unknown.refused, undefined);
    assert.equal(other.remote(), next);
    assert.deepEqual(tsc.trees, ["head"]);
    assert.deepEqual(unknown.rows.map((r) => [r.outcome, r.reason]),
      [["head_fails", "the failure was there before the round: the head this round began from is not known"]]);
  }
});

test("W1-T13421 criterion 3: a round that merged a red main is not blamed for main's failure, and one that merged a green main is judged as usual", async (t) => {
  const fx = lane(t);
  const start = fx.commit("round.ts", GOOD);
  fx.publish();
  const redMain = fx.moveMain("main.ts", BAD);
  fx.git("merge", "-q", "--no-edit", "origin/main");
  const tsc = compiler();
  const merged = await push(fx, start, { typecheck: tsc.typecheck });
  assert.equal(merged.refused, undefined);
  assert.equal(fx.remote(), fx.git("rev-parse", "HEAD"));
  assert.deepEqual(tsc.trees, ["head", "start", "main"]);
  assert.equal(merged.rows[0]?.reason, `the failure was there before the round: the main this round merged (${redMain.slice(0, 9)}) fails too`);

  const other = lane(t);
  const before = other.commit("round.ts", GOOD);
  other.publish();
  other.moveMain("other.ts", GOOD);
  other.git("merge", "-q", "--no-edit", "origin/main");
  other.commit("round.ts", BAD);
  other.moveMain("later.ts", GOOD); // the branch holds the main it merged, not this one
  const again = compiler();
  const judged = await push(other, before, { typecheck: again.typecheck });
  assert.deepEqual(judged.refused?.refusal?.censuses, ["head-typecheck"]);
  assert.deepEqual(again.trees, ["tree", "head", "start", "main"]);
});

test("W1-T13421 criterion 3: a typecheck that cannot run is skipped by name and the head is pushed", async (t) => {
  const none = { status: null, output: "spawn failed", timedOut: false };
  const slow = { status: null, output: "", timedOut: true };
  const crash = { status: 2, output: "fatal error: out of memory", timedOut: false };
  const real = (fx: Lane): MergeProbeGit => defaultMergeProbeGit(fx.dir);
  const without = (fx: Lane, match: (args: readonly string[]) => boolean): MergeProbeGit =>
    async (args) => match(args) ? { status: 128, stdout: "" } : real(fx)(args);
  // `silent`: no failing head was seen, so the push writes no row, as before.
  const cases: Array<{ reason: RegExp; ports: (fx: Lane, start: string) => MergedTypecheckPorts; merges?: true; silent?: true }> = [
    { reason: /^head typecheck timed out$/, ports: () => compiler({ head: slow }), silent: true },
    { reason: /^head typecheck could not run:spawn failed$/, ports: () => compiler({ head: none }), silent: true },
    { reason: /^head typecheck exited 2 and named no compiler error$/, ports: () => compiler({ head: crash }) },
    { reason: /^start typecheck timed out$/, ports: () => compiler({ start: slow }) },
    { reason: /^start typecheck could not run:/, ports: () => compiler({ start: none }) },
    { reason: /^main typecheck timed out$/, ports: () => compiler({ main: slow }), merges: true },
    { reason: /^git archive of the head failed$/, ports: (fx) => ({ ...compiler(), git: without(fx, (a) => a[0] === "archive") }), silent: true },
    { reason: /^git archive of the round's starting head failed$/, ports: (fx, start) => ({ ...compiler(), git: without(fx, (a) => a[0] === "archive" && a.at(-1) === start) }) },
    { reason: /^the round's own history is unreadable$/, ports: (fx, start) => ({ ...compiler(), git: without(fx, (a) => a.includes("--is-ancestor") && a.at(-1) === start) }) },
    { reason: /^origin\/main unreadable$/, ports: (fx) => ({ ...compiler(), git: without(fx, (a) => a.includes("origin/main")) }), silent: true },
  ];
  for (const c of cases) {
    const fx = lane(t);
    const start = fx.commit("round.ts", GOOD);
    fx.publish();
    if (c.merges) {
      fx.moveMain("other.ts", GOOD);
      fx.git("merge", "-q", "--no-edit", "origin/main");
    }
    const head = fx.commit("round.ts", BAD);
    const ports = c.ports(fx, start);
    const result = await mergedHeadTypechecks(fx.dir, { ...ports, fixRound: { startSha: start } });
    assert.ok(result.outcome === "skipped");
    assert.match(result.reason, c.reason);
    const { refused, rows } = await push(fx, start, ports);
    assert.equal(refused, undefined, String(c.reason));
    assert.equal(fx.remote(), head, String(c.reason));
    assert.deepEqual(rows.map((r) => [r.step, r.outcome, r.reason]), c.silent ? [] : [["fix.push_typecheck", "skipped", result.reason]]);
  }
});

test("W1-T13421 criterion 3: a merged-tree failure still refuses under its own check, and a pass still pushes with no row", async (t) => {
  const fx = lane(t);
  const start = fx.commit("round.ts", GOOD);
  fx.publish();
  const passing = fx.commit("round.ts", "export const mine = 'CLASH';\n");
  const alone = compiler();
  assert.deepEqual(await push(fx, start, { typecheck: alone.typecheck }), { rows: [] });
  assert.equal(fx.remote(), passing);
  assert.deepEqual(alone.trees, ["head"]);

  const mainSha = fx.moveMain("other.ts", "export const theirs = 'CLASH';\n");
  fx.commit("extra.ts", GOOD);
  const tsc = compiler();
  const { refused } = await push(fx, passing, { typecheck: tsc.typecheck });
  assert.deepEqual(refused?.refusal?.censuses, ["merged-tree-typecheck"]);
  assert.ok(refused!.refusal!.text.startsWith(`merged-tree-typecheck: this head compiles alone but NOT merged with origin/main (${mainSha.slice(0, 9)}), ` +
    "which is the tree CI builds — merge origin/main into the branch and fix the errors:\n"));
  assert.deepEqual(tsc.trees, ["tree", "head"]);
  assert.equal(fx.remote(), passing);
  assert.ok(existsSync(join(fx.dir, "extra.ts")), "the round's work stays in its worktree");
});

test("W1-T13421 criterion 3: a head_fails answer that names no origin never refuses", () => {
  assert.deepEqual(fixPushTypecheckVerdict({ outcome: "head_fails", mainSha: "a".repeat(40), text: "x" }),
    { row: { outcome: "head_fails", reason: "the failure was there before the round: nothing says the round made it", errors: "x" } });
});
